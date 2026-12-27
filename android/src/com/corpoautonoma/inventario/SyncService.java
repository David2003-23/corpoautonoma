package com.corpoautonoma.inventario;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * Mantiene el servidor de trabajadores funcionando aunque la app esté cerrada
 * o la pantalla apagada. Android exige mostrar una notificación fija mientras
 * tanto.
 */
public class SyncService extends Service {
    private static final int NOTIF_ID = 7;
    private static final String CHANNEL = "trabajadores";

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private int lastCount = -1;
    private int ticks;

    private final Runnable onChange = new Runnable() {
        @Override public void run() { handler.post(updater); }
    };
    private final Runnable updater = new Runnable() {
        @Override public void run() { refreshNotification(false); }
    };
    private final Runnable periodic = new Runnable() {
        @Override public void run() {
            refreshNotification(false);
            if (++ticks % 4 == 0) SyncServer.get(SyncService.this).persistSeen();
            handler.postDelayed(this, 15_000);
        }
    };

    public static void start(Context c) {
        Intent i = new Intent(c, SyncService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                Context.class.getMethod("startForegroundService", Intent.class).invoke(c, i);
                return;
            } catch (Exception ignored) { }
        }
        c.startService(i);
    }

    public static void stop(Context c) {
        c.stopService(new Intent(c, SyncService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        refreshNotification(true);
        SyncServer srv = SyncServer.get(this);
        if (!srv.isEnabled()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        srv.start();
        if (!SyncServer.listeners.contains(onChange)) SyncServer.listeners.add(onChange);
        acquireLocks();
        handler.removeCallbacks(periodic);
        handler.postDelayed(periodic, 15_000);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        SyncServer.listeners.remove(onChange);
        handler.removeCallbacksAndMessages(null);
        SyncServer.get(this).stop();
        releaseLocks();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void acquireLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "inventario:trabajadores");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "inventario:trabajadores");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        } catch (Exception ignored) { }
    }

    private void releaseLocks() {
        try { if (wakeLock != null) wakeLock.release(); } catch (Exception ignored) { }
        try { if (wifiLock != null) wifiLock.release(); } catch (Exception ignored) { }
        wakeLock = null;
        wifiLock = null;
    }

    private void refreshNotification(boolean first) {
        SyncServer srv = SyncServer.get(this);
        int n = srv.onlineCount();
        if (!first && n == lastCount) return;
        lastCount = n;
        String ip = SyncServer.localIp();
        String title = n == 0 ? "Conexión con trabajadores activa" : n == 1 ? "1 trabajador conectado" : n + " trabajadores conectados";
        String text = ip.isEmpty() ? "Conecta este celular al WiFi del negocio" : "Toca para abrir Inventario";
        Notification notif = build(title, text);
        if (first) startForeground(NOTIF_ID, notif);
        else ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(NOTIF_ID, notif);
    }

    @SuppressWarnings("deprecation")
    private Notification build(String title, String text) {
        Notification.Builder b = new Notification.Builder(this);
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                Class<?> chClass = Class.forName("android.app.NotificationChannel");
                Object ch = chClass.getConstructor(String.class, CharSequence.class, int.class)
                        .newInstance(CHANNEL, "Conexión con trabajadores", 2 /* IMPORTANCE_LOW */);
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                NotificationManager.class.getMethod("createNotificationChannel", chClass).invoke(nm, ch);
                Notification.Builder.class.getMethod("setChannelId", String.class).invoke(b, CHANNEL);
            } catch (Exception ignored) { }
        }
        int icon = getResources().getIdentifier("ic_stat_sync", "drawable", getPackageName());
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | 0x04000000 /* FLAG_IMMUTABLE */);
        return b.setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(icon != 0 ? icon : getApplicationInfo().icon)
                .setOngoing(true)
                .setContentIntent(pi)
                .setPriority(Notification.PRIORITY_LOW)
                .build();
    }
}
