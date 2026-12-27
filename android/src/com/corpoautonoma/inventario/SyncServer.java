package com.corpoautonoma.inventario;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.URLDecoder;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPOutputStream;

/**
 * Servidor local del celular principal. Los celulares de los trabajadores se
 * conectan por el WiFi del negocio, después de vincularse con un código QR.
 *
 * Guarda una copia de los productos (sin fotos) que envía la app web, para
 * poder atender consultas aunque la app esté cerrada, y una bandeja de
 * eventos (conteos, productos nuevos y cambios de precio) que la app web
 * aplica a su base de datos cuando se abre.
 */
public final class SyncServer {
    public static final int PORT = 8765;
    public static final int DISCOVERY_PORT = 8799;
    static final String DISCOVER_ASK = "INVENTARIO?";
    static final String DISCOVER_ANSWER = "INVENTARIO!";
    private static final int MAX_BODY = 8 * 1024 * 1024;
    private static final long ONLINE_MS = 30_000;

    private static SyncServer instance;

    public static synchronized SyncServer get(Context c) {
        if (instance == null) instance = new SyncServer(c.getApplicationContext());
        return instance;
    }

    /** Avisos de cambios (llegan trabajadores o eventos) para la app abierta y la notificación. */
    public static final List<Runnable> listeners = new CopyOnWriteArrayList<Runnable>();

    private final File dir;
    private final SecureRandom random = new SecureRandom();
    private JSONObject config;
    private JSONArray devices;
    private JSONArray products = new JSONArray();
    private JSONArray pending = new JSONArray();
    private long version = 1;
    private String catalogCache;
    private long catalogCacheVersion = -1;
    private JSONArray inbox;
    private LinkedHashSet<String> seen = new LinkedHashSet<String>();
    private final Map<String, Long> lastSeen = new HashMap<String, Long>();

    private volatile boolean running;
    private ServerSocket server;
    private DatagramSocket udp;
    private ExecutorService pool;
    private int port = PORT;

    private SyncServer(Context ctx) {
        dir = new File(ctx.getFilesDir(), "sync");
        dir.mkdirs();
        config = readObject("config.json");
        if (!config.has("key")) put(config, "key", token(9));
        if (!config.has("sid")) put(config, "sid", token(6));
        devices = readArray("devices.json");
        JSONObject cat = readObject("catalog.json");
        products = cat.optJSONArray("products") != null ? cat.optJSONArray("products") : new JSONArray();
        pending = cat.optJSONArray("pending") != null ? cat.optJSONArray("pending") : new JSONArray();
        version = Math.max(1, cat.optLong("version", 1)) + 1;
        inbox = readArray("inbox.json");
        JSONArray s = readArray("seen.json");
        for (int i = 0; i < s.length(); i++) seen.add(s.optString(i));
        save("config.json", config.toString());
    }

    // ------------------------------------------------------------ estado

    public synchronized boolean isEnabled() { return config.optBoolean("enabled", false); }

    public synchronized void setEnabled(boolean on) {
        put(config, "enabled", on);
        save("config.json", config.toString());
    }

    public synchronized String status() {
        JSONObject o = new JSONObject();
        put(o, "enabled", isEnabled());
        put(o, "running", running);
        put(o, "ip", localIp());
        put(o, "port", port);
        put(o, "key", config.optString("key"));
        put(o, "sid", config.optString("sid"));
        put(o, "events", inbox.length());
        JSONArray list = new JSONArray();
        long now = System.currentTimeMillis();
        for (int i = 0; i < devices.length(); i++) {
            JSONObject d = devices.optJSONObject(i);
            JSONObject x = new JSONObject();
            put(x, "id", d.optString("id"));
            put(x, "name", d.optString("name"));
            put(x, "role", d.optString("role", "counter"));
            put(x, "pairedAt", d.optLong("pairedAt"));
            long seenAt = seenAt(d);
            put(x, "lastSeen", seenAt);
            put(x, "online", seenAt > 0 && now - seenAt < ONLINE_MS);
            list.put(x);
        }
        put(o, "devices", list);
        return o.toString();
    }

    public synchronized int onlineCount() {
        long now = System.currentTimeMillis();
        int n = 0;
        for (int i = 0; i < devices.length(); i++) {
            long s = seenAt(devices.optJSONObject(i));
            if (s > 0 && now - s < ONLINE_MS) n++;
        }
        return n;
    }

    private long seenAt(JSONObject d) {
        Long l = lastSeen.get(d.optString("id"));
        return l != null ? l : d.optLong("lastSeen", 0);
    }

    /** La app web envía la lista de productos (sin fotos) y los productos pendientes de aprobar. */
    public synchronized void setCatalog(String productsJson, String pendingJson) {
        try {
            products = new JSONArray(productsJson);
            pending = new JSONArray(pendingJson);
        } catch (JSONException e) {
            return;
        }
        version++;
        saveCatalog();
    }

    public synchronized String takeEvents() { return inbox.toString(); }

    public synchronized void ack(String idsJson) {
        try {
            JSONArray ids = new JSONArray(idsJson);
            java.util.HashSet<String> set = new java.util.HashSet<String>();
            for (int i = 0; i < ids.length(); i++) set.add(ids.optString(i));
            JSONArray keep = new JSONArray();
            for (int i = 0; i < inbox.length(); i++) {
                JSONObject e = inbox.optJSONObject(i);
                if (e != null && !set.contains(e.optString("id"))) keep.put(e);
            }
            inbox = keep;
            save("inbox.json", inbox.toString());
        } catch (JSONException ignored) { }
    }

    public synchronized void setRole(String id, String role) {
        JSONObject d = device(id);
        if (d == null) return;
        put(d, "role", "editor".equals(role) ? "editor" : "counter");
        saveDevices();
        notifyListeners();
    }

    public synchronized void removeDevice(String id) {
        JSONArray keep = new JSONArray();
        for (int i = 0; i < devices.length(); i++) {
            JSONObject d = devices.optJSONObject(i);
            if (!id.equals(d.optString("id"))) keep.put(d);
        }
        devices = keep;
        lastSeen.remove(id);
        saveDevices();
        notifyListeners();
    }

    /** Cambia la clave del QR: los QR anteriores dejan de servir para vincular celulares nuevos. */
    public synchronized void newKey() {
        put(config, "key", token(9));
        save("config.json", config.toString());
    }

    // ------------------------------------------------------- servidor

    public synchronized void start() {
        if (running) return;
        running = true;
        pool = Executors.newFixedThreadPool(6);
        ServerSocket ss = null;
        for (int p = PORT; p < PORT + 10 && ss == null; p++) {
            try {
                ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(p));
                port = p;
            } catch (IOException e) {
                try { ss.close(); } catch (Exception ignored) { }
                ss = null;
            }
        }
        if (ss == null) { running = false; pool.shutdownNow(); return; }
        server = ss;
        final ServerSocket srv = ss;
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                while (running) {
                    try {
                        final Socket s = srv.accept();
                        pool.execute(new Runnable() { @Override public void run() { handle(s); } });
                    } catch (IOException e) {
                        if (!running) break;
                    }
                }
            }
        }, "sync-http");
        t.start();
        startDiscovery();
        notifyListeners();
    }

    public synchronized void stop() {
        if (!running) return;
        running = false;
        try { server.close(); } catch (Exception ignored) { }
        try { if (udp != null) udp.close(); } catch (Exception ignored) { }
        pool.shutdownNow();
        saveDevices();
        notifyListeners();
    }

    public boolean isRunning() { return running; }

    /** Responde a los trabajadores que buscan el celular principal (por si cambió la IP). */
    private void startDiscovery() {
        try {
            udp = new DatagramSocket(null);
            udp.setReuseAddress(true);
            udp.setBroadcast(true);
            udp.bind(new InetSocketAddress(DISCOVERY_PORT));
        } catch (SocketException e) {
            udp = null;
            return;
        }
        final DatagramSocket sock = udp;
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                byte[] buf = new byte[512];
                while (running) {
                    try {
                        DatagramPacket p = new DatagramPacket(buf, buf.length);
                        sock.receive(p);
                        String msg = new String(p.getData(), 0, p.getLength(), "UTF-8");
                        if (!msg.startsWith(DISCOVER_ASK)) continue;
                        String sid = msg.substring(DISCOVER_ASK.length()).trim();
                        String mySid;
                        synchronized (SyncServer.this) { mySid = config.optString("sid"); }
                        if (!sid.equals(mySid)) continue;
                        byte[] out = (DISCOVER_ANSWER + mySid + " " + port).getBytes("UTF-8");
                        sock.send(new DatagramPacket(out, out.length, p.getAddress(), p.getPort()));
                    } catch (IOException e) {
                        if (!running) break;
                    }
                }
            }
        }, "sync-udp");
        t.start();
    }

    private void handle(Socket s) {
        try {
            s.setSoTimeout(20_000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            String requestLine = readLine(in);
            if (requestLine == null) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            String target = parts[1];
            Map<String, String> headers = new HashMap<String, String>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int c = line.indexOf(':');
                if (c > 0) headers.put(line.substring(0, c).trim().toLowerCase(Locale.ROOT), line.substring(c + 1).trim());
            }
            int len = 0;
            try { len = Integer.parseInt(headers.containsKey("content-length") ? headers.get("content-length") : "0"); } catch (NumberFormatException ignored) { }
            if (len > MAX_BODY) { respond(s, 413, "{\"error\":\"too_large\"}", false); return; }
            byte[] body = new byte[len];
            int off = 0;
            while (off < len) {
                int n = in.read(body, off, len - off);
                if (n < 0) break;
                off += n;
            }
            String path = target;
            Map<String, String> query = new HashMap<String, String>();
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                for (String kv : target.substring(q + 1).split("&")) {
                    int e = kv.indexOf('=');
                    if (e > 0) query.put(kv.substring(0, e), URLDecoder.decode(kv.substring(e + 1), "UTF-8"));
                }
            }
            String enc = headers.get("accept-encoding");
            boolean gzip = enc != null && enc.contains("gzip");
            String text = new String(body, 0, off, "UTF-8");
            String[] res = route(method, path, query, headers.get("x-token"), text);
            respond(s, Integer.parseInt(res[0]), res[1], gzip);
        } catch (Exception e) {
            try { respond(s, 500, "{\"error\":\"server\"}", false); } catch (Exception ignored) { }
        } finally {
            try { s.close(); } catch (IOException ignored) { }
        }
    }

    private String[] route(String method, String path, Map<String, String> query, String token, String body) throws JSONException {
        if (path.equals("/hello")) {
            JSONObject o = new JSONObject();
            synchronized (this) { put(o, "sid", config.optString("sid")); }
            put(o, "app", "inventario");
            return ok(o);
        }
        if (path.equals("/pair") && method.equals("POST")) return pair(new JSONObject(body));
        synchronized (this) {
            JSONObject d = deviceByToken(token);
            if (d == null) return new String[] { "401", "{\"error\":\"unpaired\"}" };
            lastSeen.put(d.optString("id"), System.currentTimeMillis());
            if (path.equals("/state")) return state(d, query.get("v"));
            if (path.equals("/events") && method.equals("POST")) return events(d, new JSONObject(body));
        }
        return new String[] { "404", "{\"error\":\"not_found\"}" };
    }

    private synchronized String[] pair(JSONObject req) {
        if (!config.optString("key").equals(req.optString("key"))) return new String[] { "403", "{\"error\":\"key\"}" };
        String name = req.optString("name", "").trim();
        if (name.isEmpty()) name = "Trabajador";
        if (name.length() > 40) name = name.substring(0, 40);
        JSONObject d = new JSONObject();
        put(d, "id", token(4));
        put(d, "token", token(18));
        put(d, "name", name);
        put(d, "role", "counter");
        put(d, "pairedAt", System.currentTimeMillis());
        put(d, "lastSeen", System.currentTimeMillis());
        devices.put(d);
        lastSeen.put(d.optString("id"), System.currentTimeMillis());
        saveDevices();
        notifyListeners();
        JSONObject o = new JSONObject();
        put(o, "id", d.optString("id"));
        put(o, "token", d.optString("token"));
        put(o, "name", name);
        put(o, "role", "counter");
        put(o, "sid", config.optString("sid"));
        return ok(o);
    }

    private String[] state(JSONObject d, String v) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\"role\":").append(JSONObject.quote(d.optString("role", "counter")))
          .append(",\"name\":").append(JSONObject.quote(d.optString("name")))
          .append(",\"version\":").append(version)
          .append(",\"events\":").append(inbox.length());
        if (!String.valueOf(version).equals(v)) {
            if (catalogCacheVersion != version) {
                catalogCache = ",\"products\":" + products.toString() + ",\"pending\":" + pending.toString();
                catalogCacheVersion = version;
            }
            sb.append(catalogCache);
        }
        sb.append('}');
        return new String[] { "200", sb.toString() };
    }

    private String[] events(JSONObject d, JSONObject req) {
        JSONArray list = req.optJSONArray("events");
        JSONArray accepted = new JSONArray();
        JSONArray rejected = new JSONArray();
        boolean catalogChanged = false;
        boolean added = false;
        if (list != null) {
            for (int i = 0; i < list.length(); i++) {
                JSONObject ev = list.optJSONObject(i);
                if (ev == null) continue;
                String id = ev.optString("id");
                if (id.isEmpty()) continue;
                if (seen.contains(id)) { accepted.put(id); continue; }
                String type = ev.optString("type");
                put(ev, "by", d.optString("name"));
                put(ev, "deviceId", d.optString("id"));
                put(ev, "receivedAt", System.currentTimeMillis());
                if (type.equals("count")) {
                    if (ev.optString("code").isEmpty() || ev.optDouble("qty", 0) <= 0) { reject(rejected, id, "invalid"); continue; }
                } else if (type.equals("product")) {
                    if (ev.optString("pid").isEmpty() || ev.optString("name").trim().isEmpty()) { reject(rejected, id, "invalid"); continue; }
                    addPending(ev);
                    catalogChanged = true;
                } else if (type.equals("edit")) {
                    if (!"editor".equals(d.optString("role"))) { reject(rejected, id, "role"); continue; }
                    if (!applyEdit(ev)) { reject(rejected, id, "not_found"); continue; }
                    catalogChanged = true;
                } else {
                    reject(rejected, id, "type");
                    continue;
                }
                inbox.put(ev);
                rememberSeen(id);
                accepted.put(id);
                added = true;
            }
        }
        if (catalogChanged) { version++; saveCatalog(); }
        if (added) {
            save("inbox.json", inbox.toString());
            JSONArray s = new JSONArray();
            for (String x : seen) s.put(x);
            save("seen.json", s.toString());
            notifyListeners();
        }
        JSONObject o = new JSONObject();
        put(o, "accepted", accepted);
        put(o, "rejected", rejected);
        put(o, "version", version);
        return ok(o);
    }

    private void addPending(JSONObject ev) {
        String pid = ev.optString("pid");
        for (int i = 0; i < pending.length(); i++) {
            if (pid.equals(pending.optJSONObject(i).optString("id"))) return;
        }
        JSONObject p = new JSONObject();
        put(p, "id", pid);
        put(p, "barcode", ev.optString("barcode"));
        put(p, "name", ev.optString("name"));
        put(p, "unit", ev.optString("unit", "U"));
        for (String k : new String[] { "cost", "price", "wholesale", "packValue" }) {
            if (ev.has(k) && !ev.isNull(k)) put(p, k, ev.optDouble(k));
        }
        put(p, "by", ev.optString("by"));
        pending.put(p);
    }

    private boolean applyEdit(JSONObject ev) {
        String code = ev.optString("barcode");
        JSONObject fields = ev.optJSONObject("fields");
        if (fields == null) return false;
        for (int i = 0; i < products.length(); i++) {
            JSONObject p = products.optJSONObject(i);
            if (p != null && code.equals(p.optString("barcode"))) {
                Iterator<String> it = fields.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    if (k.equals("cost") || k.equals("price") || k.equals("wholesale") || k.equals("packValue")) {
                        put(p, k, fields.isNull(k) ? JSONObject.NULL : fields.opt(k));
                    }
                }
                return true;
            }
        }
        return false;
    }

    private void reject(JSONArray rejected, String id, String reason) {
        JSONObject r = new JSONObject();
        put(r, "id", id);
        put(r, "reason", reason);
        rejected.put(r);
    }

    private void rememberSeen(String id) {
        seen.add(id);
        while (seen.size() > 5000) {
            Iterator<String> it = seen.iterator();
            it.next();
            it.remove();
        }
    }

    private JSONObject device(String id) {
        for (int i = 0; i < devices.length(); i++) {
            JSONObject d = devices.optJSONObject(i);
            if (d != null && id.equals(d.optString("id"))) return d;
        }
        return null;
    }

    private JSONObject deviceByToken(String token) {
        if (token == null || token.isEmpty()) return null;
        for (int i = 0; i < devices.length(); i++) {
            JSONObject d = devices.optJSONObject(i);
            if (d != null && token.equals(d.optString("token"))) return d;
        }
        return null;
    }

    // ------------------------------------------------------- utilidades

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
            if (b.size() > 16 * 1024) throw new IOException("line too long");
        }
        if (c < 0 && b.size() == 0) return null;
        return b.toString("UTF-8");
    }

    private static void respond(Socket s, int code, String json, boolean gzip) throws IOException {
        byte[] data = json.getBytes("UTF-8");
        boolean zipped = false;
        if (gzip && data.length > 4096) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            GZIPOutputStream gz = new GZIPOutputStream(bo);
            gz.write(data);
            gz.close();
            data = bo.toByteArray();
            zipped = true;
        }
        String reason = code == 200 ? "OK" : code == 401 ? "Unauthorized" : code == 403 ? "Forbidden" : code == 404 ? "Not Found" : "Error";
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n")
         .append("Content-Type: application/json; charset=utf-8\r\n")
         .append("Content-Length: ").append(data.length).append("\r\n")
         .append("Cache-Control: no-store\r\n")
         .append("Connection: close\r\n");
        if (zipped) h.append("Content-Encoding: gzip\r\n");
        h.append("\r\n");
        OutputStream out = s.getOutputStream();
        out.write(h.toString().getBytes("UTF-8"));
        out.write(data);
        out.flush();
    }

    private static String[] ok(JSONObject o) { return new String[] { "200", o.toString() }; }

    /** IP del celular en el WiFi (o en su zona Wi-Fi compartida). */
    public static String localIp() {
        String forced = System.getProperty("inventario.ip");
        if (forced != null) return forced; // solo para pruebas en computador
        try {
            List<NetworkInterface> list = Collections.list(NetworkInterface.getNetworkInterfaces());
            String best = "";
            int bestScore = -1;
            for (NetworkInterface ni : list) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String n = ni.getName().toLowerCase(Locale.ROOT);
                int score = n.startsWith("wlan") ? 3 : (n.startsWith("ap") || n.startsWith("swlan") || n.contains("softap")) ? 2 : n.startsWith("eth") ? 1 : 0;
                if (n.startsWith("rmnet") || n.startsWith("ccmni") || n.startsWith("tun") || n.startsWith("dummy")) continue;
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (!(a instanceof Inet4Address) || a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    // Preferir direcciones privadas (192.168.x, 10.x, 172.16-31.x), y entre ellas las del WiFi
                    int sc = score * 2 + (a.isSiteLocalAddress() ? 1 : 0);
                    if ((score > 0 || a.isSiteLocalAddress()) && sc > bestScore) {
                        best = a.getHostAddress();
                        bestScore = sc;
                    }
                }
            }
            return best;
        } catch (Exception e) {
            return "";
        }
    }

    private String token(int bytes) {
        byte[] b = new byte[bytes];
        random.nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x));
        return sb.toString();
    }

    private void notifyListeners() {
        for (Runnable r : listeners) {
            try { r.run(); } catch (Exception ignored) { }
        }
    }

    private void saveDevices() {
        for (int i = 0; i < devices.length(); i++) {
            JSONObject d = devices.optJSONObject(i);
            Long l = lastSeen.get(d.optString("id"));
            if (l != null) put(d, "lastSeen", l);
        }
        save("devices.json", devices.toString());
    }

    /** Guarda periódicamente la última conexión de cada trabajador. */
    public synchronized void persistSeen() { saveDevices(); }

    private void saveCatalog() {
        JSONObject o = new JSONObject();
        put(o, "version", version);
        put(o, "products", products);
        put(o, "pending", pending);
        save("catalog.json", o.toString());
    }

    private JSONObject readObject(String name) {
        try { return new JSONObject(read(name)); } catch (Exception e) { return new JSONObject(); }
    }

    private JSONArray readArray(String name) {
        try { return new JSONArray(read(name)); } catch (Exception e) { return new JSONArray(); }
    }

    private String read(String name) throws IOException {
        File f = new File(dir, name);
        FileInputStream in = new FileInputStream(f);
        try {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            return b.toString("UTF-8");
        } finally { in.close(); }
    }

    private void save(String name, String text) {
        File tmp = new File(dir, name + ".tmp");
        try {
            FileOutputStream out = new FileOutputStream(tmp);
            try { out.write(text.getBytes("UTF-8")); out.getFD().sync(); } finally { out.close(); }
            if (!tmp.renameTo(new File(dir, name))) tmp.delete();
        } catch (IOException ignored) { tmp.delete(); }
    }

    private static void put(JSONObject o, String k, Object v) {
        try { o.put(k, v); } catch (JSONException ignored) { }
    }

    @SuppressWarnings("unused")
    private static List<String> keys(JSONObject o) {
        List<String> l = new ArrayList<String>();
        Iterator<String> it = o.keys();
        while (it.hasNext()) l.add(it.next());
        return l;
    }
}
