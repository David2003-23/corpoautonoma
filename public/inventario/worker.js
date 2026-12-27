/* Inventario Trabajador — consulta productos y cuenta inventario en el celular
 * de un trabajador, conectado por WiFi al celular principal del negocio.
 * Se vincula con un código QR (sin usuario ni contraseña). Guarda una copia de
 * los productos para consultar sin conexión, y lo que cuenta queda en espera
 * hasta que el celular principal lo recibe. */
(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Utilidades (las mismas de la app principal)
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const money = new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 2, minimumFractionDigits: 0 });
  const num = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 2 });
  const numQty = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 3 });
  const fmtMoney = (v) => money.format(Number(v) || 0);
  const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
  const fmtQty = (q, unit) => `${numQty.format(round3(q))} ${unit === "Kg" ? "Kg" : unit === "Paq" ? "Paq" : "U"}`;
  const parseMoney = (s) => Number(String(s ?? "").replace(/\D/g, "")) || 0;
  const parseQty = (s) => {
    const n = Number(String(s ?? "").trim().replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const cleanCode = (s) => String(s ?? "").trim();
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
  const getRadio = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value || "U";
  const setRadio = (name, value) => {
    const r = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (r) r.checked = true;
  };
  const isNoCode = (code) => /^SC-\d+$/.test(code || "");
  const packOf = (p) => (p?.packValue > 0 ? p.packValue : 0);
  const costFor = (p, unit) => (unit === "Paq" ? packOf(p) : p?.cost || 0);
  const codeText = (p) => (p.pend ? (p.barcode ? p.barcode : "Sin código") : isNoCode(p.barcode) ? "Sin código" : p.barcode);
  const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const fmtTime = (t) => new Date(t).toLocaleString("es-CO", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

  const ls = {
    get(k, def) { try { const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch { return def; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin espacio */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* nada */ } },
  };

  let toastTimer;
  function toast(msg, kind = "") {
    const t = $("toast");
    t.textContent = msg;
    t.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = "toast"), 2600);
  }

  function confirmDialog(text, yesLabel = "Sí, continuar") {
    return new Promise((resolve) => {
      const box = $("confirm");
      $("confirmText").textContent = text;
      $("confirmYes").textContent = yesLabel;
      box.hidden = false;
      const done = (v) => {
        box.hidden = true;
        $("confirmYes").onclick = $("confirmNo").onclick = box.onclick = null;
        resolve(v);
      };
      $("confirmYes").onclick = () => done(true);
      $("confirmNo").onclick = () => done(false);
      box.onclick = (e) => e.target === box && done(false);
    });
  }

  function feedback() {
    try { navigator.vibrate?.(60); } catch { /* sin vibración */ }
  }

  // ---------------------------------------------------------------------------
  // Estado guardado en el celular
  // ---------------------------------------------------------------------------
  // conn: { host, port, token, id, name, sid, role }
  let conn = ls.get("w-conn", null);
  // Lo que falta enviar al celular principal (conteos, productos nuevos, cambios de precio)
  let queue = ls.get("w-queue", []);
  // Mi lista de conteos (solo para que el trabajador lleve la cuenta)
  let mine = ls.get("w-mine", []);
  const saveConn = () => ls.set("w-conn", conn);
  const saveQueue = () => ls.set("w-queue", queue);
  const saveMine = () => ls.set("w-mine", mine.slice(0, 500));

  // Copia de los productos del celular principal (IndexedDB, puede ser grande)
  let catalog = { version: 0, products: [], pending: [], at: 0 };
  let index = null;
  function idb() {
    return (idb.p ||= new Promise((resolve, reject) => {
      const r = indexedDB.open("trabajador-db", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
  }
  async function kv(mode, fn) {
    const d = await idb();
    return new Promise((resolve, reject) => {
      const t = d.transaction("kv", mode);
      const req = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
    });
  }
  const loadCatalog = async () => { catalog = (await kv("readonly", (s) => s.get("catalog"))) || catalog; index = null; };
  const saveCatalog = () => kv("readwrite", (s) => s.put(catalog, "catalog")).catch(() => {});

  /** Productos + pendientes de aprobación, listos para buscar. */
  function getIndex() {
    if (index) return index;
    const prods = (catalog.products || []).map((p) => ({ ...p, n: norm(p.name) }));
    const pend = (catalog.pending || []).map((p) => ({ ...p, pend: true, code: p.barcode || p.id, n: norm(p.name) }));
    index = prods.concat(pend).sort((a, b) => a.name.localeCompare(b.name, "es"));
    return index;
  }
  const keyOf = (p) => (p.pend ? p.barcode || p.id : p.barcode);
  function findByCode(code) {
    const idx = getIndex();
    return idx.find((p) => !p.pend && p.barcode === code) || idx.find((p) => p.pend && (p.barcode === code || p.id === code)) || null;
  }
  function search(q, limit = 8) {
    const nq = norm(q);
    if (!nq) return [];
    const words = nq.split(/\s+/);
    const out = [];
    for (const p of getIndex()) {
      if ((p.barcode || "").includes(nq) || words.every((w) => p.n.includes(w))) {
        out.push(p);
        if (out.length >= limit) break;
      }
    }
    return out.sort((a, b) => (b.n.startsWith(nq) ? 1 : 0) - (a.n.startsWith(nq) ? 1 : 0));
  }
  function resolveTyped(text) {
    if (!text) return { status: "empty" };
    const exact = findByCode(text);
    if (exact) return { status: "found", product: exact };
    const results = search(text, 50);
    if (results.length === 1) return { status: "found", product: results[0] };
    if (results.length > 1) return { status: "many" };
    return { status: /\s/.test(text) || !/\d/.test(text) ? "noname" : "nocode" };
  }

  // ---------------------------------------------------------------------------
  // Red: peticiones al celular principal (a través de la app Android)
  // ---------------------------------------------------------------------------
  const Net = window.AndroidSync?.http ? window.AndroidSync : null;
  const waiting = new Map();
  let seq = 0;
  window.__httpDone = (id, status) => {
    const done = waiting.get(id);
    if (!done) return;
    waiting.delete(id);
    let data = null;
    try { const t = Net.httpTake(id); data = t ? JSON.parse(t) : null; } catch { data = null; }
    done({ status, data });
  };
  function http(method, path, body, target = conn) {
    return new Promise((resolve) => {
      if (!Net) return resolve({ status: 0, data: null });
      const id = `h${++seq}`;
      waiting.set(id, resolve);
      Net.http(id, method, `http://${target.host}:${target.port}${path}`, target.token || "", body ? JSON.stringify(body) : "");
    });
  }
  const discovering = new Map();
  window.__discoverDone = (id, found) => {
    const done = discovering.get(id);
    if (done) { discovering.delete(id); done(found || ""); }
  };
  /** Busca el celular principal en el WiFi, por si cambió de dirección. */
  function discover(sid) {
    return new Promise((resolve) => {
      if (!Net?.discover) return resolve("");
      const id = `d${++seq}`;
      discovering.set(id, resolve);
      Net.discover(id, sid);
    });
  }

  // ---------------------------------------------------------------------------
  // Sincronización
  // ---------------------------------------------------------------------------
  let lastOk = ls.get("w-lastOk", 0);
  let fails = 0;
  let lastFail = 0;
  let ticking = false;

  async function tick() {
    if (!conn || ticking) return;
    ticking = true;
    try {
      if (queue.length) {
        const batch = queue.slice(0, 100);
        const r = await http("POST", "/events", { events: batch });
        if (r.status !== 200) return await failed(r);
        const done = new Set(r.data.accepted || []);
        (r.data.rejected || []).forEach((x) => {
          done.add(x.id);
          const ev = batch.find((e) => e.id === x.id);
          if (x.reason === "role") toast("No tienes permiso para cambiar precios. Pídele al dueño el rol de Editor.", "err");
          else if (ev) toast(`El celular principal no aceptó: ${ev.name || "un registro"}`, "err");
        });
        queue = queue.filter((e) => !done.has(e.id));
        saveQueue();
        let changed = false;
        mine.forEach((m) => { if (m.ev && done.has(m.ev) && !m.sent) { m.sent = true; changed = true; } });
        if (changed) { saveMine(); renderMine(); }
      }
      const r = await http("GET", `/state?v=${catalog.version || 0}`);
      if (r.status !== 200 || !r.data) return await failed(r);
      fails = 0;
      lastOk = Date.now();
      ls.set("w-lastOk", lastOk);
      if (r.data.role && r.data.role !== conn.role) {
        conn.role = r.data.role;
        saveConn();
        toast(conn.role === "editor" ? "Ahora puedes cambiar precios" : "Ya no puedes cambiar precios", "ok");
        refreshResult();
      }
      if (r.data.products) {
        catalog = { version: r.data.version, products: r.data.products, pending: r.data.pending || [], at: Date.now() };
        index = null;
        await saveCatalog();
        refreshResult();
      } else {
        catalog.at = Date.now();
      }
      if (queue.length) setTimeout(tick, 200);
    } finally {
      ticking = false;
      renderNet();
    }
  }

  async function failed(r) {
    lastFail = Date.now();
    if (r.status === 401) {
      // El dueño desvinculó este celular
      conn = null;
      ls.del("w-conn");
      showSetup("El celular principal desvinculó este celular. Para volver a usarlo, escanea el código QR otra vez.");
      return;
    }
    fails++;
    if (fails === 2 || fails % 8 === 0) {
      const found = await discover(conn.sid);
      if (found) {
        const [host, port] = found.split(":");
        if (host !== conn.host || String(port) !== String(conn.port)) {
          conn.host = host;
          conn.port = Number(port) || conn.port;
          saveConn();
          setTimeout(tick, 100);
        }
      }
    }
  }

  const online = () => Date.now() - lastOk < 15000 && lastOk > lastFail;
  function renderNet() {
    const bar = $("netBar");
    if (!conn) { bar.hidden = true; return; }
    bar.hidden = false;
    const n = queue.length;
    if (online()) {
      bar.className = "netbar ok";
      $("netText").textContent = "Conectado · precios al día";
    } else {
      bar.className = "netbar off";
      $("netText").textContent = catalog.at ? `Sin conexión · precios del ${fmtTime(catalog.at)}` : "Sin conexión con el celular principal";
    }
    $("netQueue").textContent = n ? `${n} por enviar` : "";
    if (currentView === "conexion") renderConn();
  }

  function queueEvent(ev) {
    queue.push(ev);
    saveQueue();
    renderNet();
    setTimeout(tick, 50);
  }

  // ---------------------------------------------------------------------------
  // Navegación
  // ---------------------------------------------------------------------------
  const TITLES = { setup: "Inventario Trabajador", consultar: "Consultar", inventario: "Inventario", conexion: "Conexión" };
  let currentView = "setup";
  function showView(name) {
    currentView = name;
    closeSuggest();
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
    $("viewTitle").textContent = TITLES[name];
    $("tabbar").hidden = name === "setup";
    window.scrollTo({ top: 0 });
    if (name === "conexion") renderConn();
    if (name === "inventario") renderMine();
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));

  // ---------------------------------------------------------------------------
  // Escáner (cámara)
  // ---------------------------------------------------------------------------
  let scanner = null;
  let scanCallback = null;
  let scanning = false;
  async function openScanner(onCode, qr = false) {
    if (!window.Html5Qrcode) return toast("El escáner aún se está cargando, intenta de nuevo", "err");
    closeSuggest();
    scanCallback = onCode;
    $("scanTitle").textContent = qr ? "Apunta al código QR del celular principal" : "Apunta al código de barras";
    $("scanner").hidden = false;
    $("scanMsg").textContent = "Iniciando cámara…";
    const F = window.Html5QrcodeSupportedFormats;
    scanner ||= new Html5Qrcode("reader", {
      verbose: false,
      useBarCodeDetectorIfSupported: true,
      formatsToSupport: [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.UPC_EAN_EXTENSION, F.CODE_128, F.CODE_39, F.CODE_93, F.CODABAR, F.ITF, F.QR_CODE],
    });
    try {
      await scanner.start(
        { facingMode: "environment" },
        {
          fps: 12,
          qrbox: (w, h) => (qr
            ? { width: Math.floor(Math.min(w, h) * 0.8), height: Math.floor(Math.min(w, h) * 0.8) }
            : { width: Math.floor(Math.min(w * 0.85, 360)), height: Math.floor(Math.min(h * 0.45, 170)) }),
          aspectRatio: 1.333,
        },
        (text) => {
          if (!scanning) return;
          scanning = false;
          feedback();
          const cb = scanCallback;
          closeScanner().then(() => cb?.(String(text).trim()));
        },
        () => {}
      );
      scanning = true;
      $("scanMsg").textContent = qr ? "Centra el código QR en el recuadro" : "Centra el código dentro del recuadro";
    } catch (err) {
      console.error(err);
      $("scanMsg").textContent = "No se pudo abrir la cámara. Revisa los permisos.";
    }
  }
  async function closeScanner() {
    scanning = false;
    $("scanner").hidden = true;
    try { if (scanner?.isScanning) await scanner.stop(); } catch { /* ya detenido */ }
  }
  $("closeScanner").addEventListener("click", closeScanner);
  $("scanner").addEventListener("click", (e) => e.target === $("scanner") && closeScanner());
  document.querySelectorAll("[data-scan]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.scan);
      openScanner((code) => { input.value = code; input.dispatchEvent(new CustomEvent("scanned")); });
    });
  });
  function onCodeEntered(input, handler) {
    input.addEventListener("scanned", () => handler(cleanCode(input.value)));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); handler(cleanCode(input.value)); }
    });
  }

  // ---------------------------------------------------------------------------
  // Sugerencias por nombre
  // ---------------------------------------------------------------------------
  let suggestBox = null;
  function closeSuggest() { suggestBox?.remove(); suggestBox = null; }
  function attachSearch(input, onPick) {
    let timer;
    const cancel = () => { clearTimeout(timer); closeSuggest(); };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") cancel(); });
    input.addEventListener("scanned", cancel);
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const q = input.value.trim();
        if (q.length < 2 || (/^\d+$/.test(q) && q.length < 3)) return closeSuggest();
        const results = search(q);
        if (input.value.trim() !== q || document.activeElement !== input) return;
        closeSuggest();
        suggestBox = document.createElement("ul");
        suggestBox.className = "suggest";
        suggestBox.innerHTML = results.length
          ? results.map((p, i) => `<li><button type="button" data-pick="${i}">
              <span class="s-name">${esc(p.name)}</span>
              <span class="muted">${esc(codeText(p))} · ${fmtMoney(p.cost)}${p.pend ? " · por aprobar" : ""}</span>
            </button></li>`).join("")
          : `<li class="s-empty">Ningún producto coincide con “${esc(q)}”</li>`;
        suggestBox.addEventListener("click", (e) => {
          const b = e.target.closest("[data-pick]");
          if (!b) return;
          closeSuggest();
          onPick(results[Number(b.dataset.pick)]);
        });
        input.closest(".suggest-wrap").appendChild(suggestBox);
      }, 120);
    });
  }
  document.addEventListener("click", (e) => {
    if (suggestBox && !e.target.closest(".suggest-wrap")) closeSuggest();
  });

  document.querySelectorAll("input.money").forEach((inp) => {
    inp.addEventListener("input", () => {
      const v = parseMoney(inp.value);
      inp.value = inp.value.trim() === "" ? "" : num.format(v);
    });
  });
  const setMoney = (inp, v) => (inp.value = v || v === 0 ? num.format(Math.round(v)) : "");

  // ---------------------------------------------------------------------------
  // Vincular con el celular principal
  // ---------------------------------------------------------------------------
  let scannedQr = null;
  function showSetup(msg) {
    $("setupMsg").hidden = !msg;
    $("setupMsg").textContent = msg || "";
    $("nameStep").hidden = !scannedQr;
    showView("setup");
    renderNet();
  }
  $("scanQr").addEventListener("click", () => openScanner((text) => {
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data || data.inv !== 1 || !data.h || !data.k) {
      $("setupMsg").hidden = false;
      $("setupMsg").textContent = "Ese no es el código QR del celular principal. En el celular principal ve a Datos → Trabajadores → Vincular un trabajador.";
      return;
    }
    scannedQr = data;
    $("setupMsg").hidden = true;
    $("nameStep").hidden = false;
    $("workerName").value ||= ls.get("w-name", "");
    $("workerName").focus();
  }, true));

  $("pairBtn").addEventListener("click", async () => {
    const name = $("workerName").value.trim();
    if (!name) { $("workerName").classList.add("invalid"); $("workerName").focus(); return toast("Escribe tu nombre", "err"); }
    if (!scannedQr) return;
    $("pairBtn").disabled = true;
    $("pairBtn").textContent = "Conectando…";
    try {
      let target = { host: scannedQr.h, port: scannedQr.p };
      let r = await http("POST", "/pair", { key: scannedQr.k, name }, target);
      if (r.status === 0) {
        // ¿Cambió la dirección del celular principal?
        const found = await discover(scannedQr.s);
        if (found) {
          const [host, port] = found.split(":");
          target = { host, port: Number(port) };
          r = await http("POST", "/pair", { key: scannedQr.k, name }, target);
        }
      }
      if (r.status === 403) return showSetup("Ese código QR ya no sirve (el dueño lo cambió). Pide que te muestren el código nuevo.");
      if (r.status !== 200 || !r.data?.token) {
        return showSetup("No se pudo conectar con el celular principal. Revisa que los dos celulares estén en el mismo WiFi y que en el principal esté activa la conexión con trabajadores.");
      }
      conn = { host: target.host, port: Number(target.port), token: r.data.token, id: r.data.id, name: r.data.name, sid: r.data.sid || scannedQr.s, role: r.data.role };
      saveConn();
      ls.set("w-name", name);
      scannedQr = null;
      catalog = { version: 0, products: [], pending: [], at: 0 };
      index = null;
      toast(`Vinculado. ¡Hola, ${conn.name}!`, "ok");
      showView("inventario");
      await tick();
    } finally {
      $("pairBtn").disabled = false;
      $("pairBtn").textContent = "Vincular";
    }
  });
  $("workerName").addEventListener("input", () => $("workerName").classList.remove("invalid"));

  // ---------------------------------------------------------------------------
  // Consultar
  // ---------------------------------------------------------------------------
  let shown = null; // producto mostrado
  let editing = false;
  function showProduct(p) {
    shown = p;
    const box = $("queryResult");
    const kg = p.unit === "Kg";
    const canEdit = conn?.role === "editor" && !p.pend;
    box.innerHTML = `<div class="card">
      <div>
        <h3 style="margin:0 0 2px">${esc(p.name)}</h3>
        <span class="muted">${esc(codeText(p))} · se vende por ${kg ? "kilogramo" : "unidad"}</span>
        ${p.pend ? `<div style="margin-top:6px"><span class="badge-pend">Por aprobar · registrado por ${esc(p.by || "un trabajador")}</span></div>` : ""}
      </div>
      ${editing && canEdit ? `
        <div class="grid-2">
          <label class="field"><span>Valor de costo</span><input id="eCost" class="money" inputmode="numeric" /></label>
          <label class="field"><span>Valor de venta</span><input id="ePrice" class="money" inputmode="numeric" /></label>
        </div>
        <div class="grid-2">
          <label class="field"><span>Valor por mayor</span><input id="eWholesale" class="money" inputmode="numeric" placeholder="$ 0" /></label>
          <label class="field"><span>Valor por paquete/paca</span><input id="ePack" class="money" inputmode="numeric" placeholder="$ 0" /></label>
        </div>
        <div class="actions" style="margin-top:0">
          <button class="btn ghost" id="eCancel">Cancelar</button>
          <button class="btn primary" id="eSave">Guardar precios</button>
        </div>` : `
        <dl class="kv">
          <dt>Costo</dt><dd>${fmtMoney(p.cost)}${kg ? " /Kg" : ""}</dd>
          <dt>Venta</dt><dd>${fmtMoney(p.price)}${kg ? " /Kg" : ""}</dd>
          <dt>Ganancia</dt><dd>${fmtMoney((p.price || 0) - (p.cost || 0))}${p.cost ? ` · ${num.format(round2(((p.price - p.cost) / p.cost) * 100))} %` : ""}</dd>
          ${p.wholesale ? `<dt>Por mayor</dt><dd>${fmtMoney(p.wholesale)}</dd>` : ""}
          ${p.packValue ? `<dt>Por paquete/paca</dt><dd>${fmtMoney(p.packValue)}</dd>` : ""}
        </dl>
        <p class="hint" style="margin:6px 0 0">${online() ? "Precios al día" : catalog.at ? `Sin conexión: precios del ${fmtTime(catalog.at)}` : ""}</p>
        ${canEdit ? `<button class="btn ghost block" id="eStart">Editar precios</button>` : ""}`}
    </div>`;
    if (editing && canEdit) {
      setMoney($("eCost"), p.cost);
      setMoney($("ePrice"), p.price);
      setMoney($("eWholesale"), p.wholesale || null);
      setMoney($("ePack"), p.packValue || null);
      box.querySelectorAll("input.money").forEach((inp) => inp.addEventListener("input", () => {
        inp.value = inp.value.trim() === "" ? "" : num.format(parseMoney(inp.value));
      }));
    }
  }
  function refreshResult() {
    if (!shown || editing) return;
    const p = findByCode(keyOf(shown)) || (shown.pend ? getIndex().find((x) => !x.pend && x.name === shown.name) : null);
    if (p) showProduct(p);
  }
  function clearResult() { shown = null; editing = false; $("queryResult").innerHTML = ""; }

  async function runQuery(text) {
    closeSuggest();
    editing = false;
    const r = resolveTyped(text);
    if (r.status === "empty") return;
    if (r.status === "found") return showProduct(r.product);
    clearResult();
    if (!catalog.version && !getIndex().length) return toast("Aún no se han recibido los productos del celular principal", "err");
    if (r.status === "many") return toast("Hay varios productos con ese nombre, elige uno de la lista");
    // Ofrecer pedir que lo agreguen (queda pendiente hasta que el dueño lo apruebe)
    const isName = r.status === "noname";
    const ok = await confirmDialog(
      isName ? `No hay ningún producto llamado “${text}”. ¿Quieres registrarlo? Le llegará al dueño para que lo apruebe.`
        : `El código ${text} no está registrado. ¿Quieres registrarlo? Le llegará al dueño para que lo apruebe.`,
      "Registrar");
    if (!ok) return;
    $("qBarcode").value = "";
    showView("inventario");
    openNewForm(isName ? "" : text, isName ? text : "");
  }
  onCodeEntered($("qBarcode"), runQuery);
  attachSearch($("qBarcode"), (p) => { $("qBarcode").value = p.name; editing = false; showProduct(p); });
  $("qBarcode").addEventListener("input", () => { if ($("qBarcode").value.trim() === "") clearResult(); });
  $("scanQuery").addEventListener("click", () => openScanner((code) => { $("qBarcode").value = code; runQuery(code); }));

  $("queryResult").addEventListener("click", (e) => {
    if (e.target.id === "eStart") { editing = true; showProduct(shown); return; }
    if (e.target.id === "eCancel") { editing = false; showProduct(shown); return; }
    if (e.target.id === "eSave") {
      const p = shown;
      const fields = {
        cost: parseMoney($("eCost").value), price: parseMoney($("ePrice").value),
        wholesale: parseMoney($("eWholesale").value) || null, packValue: parseMoney($("ePack").value) || null,
      };
      if (!$("eCost").value.trim() || !$("ePrice").value.trim()) return toast("Escribe el costo y la venta", "err");
      queueEvent({ id: uid(), type: "edit", barcode: p.barcode, name: p.name, fields, at: Date.now() });
      // Mostrar el cambio de una vez (el celular principal lo confirma al sincronizar)
      const local = catalog.products.find((x) => x.barcode === p.barcode);
      if (local) Object.assign(local, fields);
      index = null;
      saveCatalog();
      editing = false;
      showProduct(findByCode(p.barcode) || { ...p, ...fields });
      toast(online() ? "Precios actualizados" : "Se enviará cuando haya conexión", "ok");
    }
  });

  // ---------------------------------------------------------------------------
  // Inventario
  // ---------------------------------------------------------------------------
  let invProduct = null;
  function updateInv() {
    const p = invProduct;
    if (!p) return;
    const unit = getRadio("invUnit");
    $("invCostLabel").textContent = unit === "Kg" ? "Costo por Kg" : unit === "Paq" ? "Valor por paquete" : "Costo por unidad";
    $("invCost").value = fmtMoney(costFor(p, unit));
    $("invTotal").value = fmtMoney(round2(costFor(p, unit) * parseQty($("invQty").value)));
    $("invPackHint").textContent = packOf(p) ? "" : "Este producto no tiene valor por paquete/paca.";
  }
  document.querySelectorAll('input[name="invUnit"]').forEach((r) => r.addEventListener("change", () => { updateInv(); $("invQty").focus(); }));
  $("invQty").addEventListener("input", () => { $("invQty").classList.remove("invalid"); updateInv(); });
  $("invQty").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addCurrent(); } });
  $("invAdd").addEventListener("click", addCurrent);

  function showForInventory(p) {
    closeSuggest();
    $("newForm").hidden = true;
    invProduct = p;
    $("invName").textContent = p.name;
    const counted = mine.filter((m) => m.code === keyOf(p)).reduce((acc, m) => ((acc[m.unit] = round3((acc[m.unit] || 0) + m.qty)), acc), {});
    const countedText = Object.entries(counted).map(([u, q]) => fmtQty(q, u)).join(" · ");
    $("invCode").innerHTML = `${esc(codeText(p))}${p.pend ? ` <span class="badge-pend">Por aprobar</span>` : ""}${countedText ? ` · ya conté: ${esc(countedText)}` : ""}`;
    const paq = document.querySelector('input[name="invUnit"][value="Paq"]');
    paq.disabled = !packOf(p);
    setRadio("invUnit", p.unit === "Kg" ? "Kg" : "U");
    $("invQty").value = "";
    $("invQty").classList.remove("invalid");
    $("invCurrent").hidden = false;
    updateInv();
    $("invQty").focus();
  }

  async function lookupForInventory(text) {
    const r = resolveTyped(text);
    if (r.status === "empty") return;
    if (r.status === "found") return showForInventory(r.product);
    $("invCurrent").hidden = true;
    invProduct = null;
    if (r.status === "many") return toast("Hay varios productos con ese nombre, elige uno de la lista");
    closeSuggest();
    const isName = r.status === "noname";
    const ok = await confirmDialog(
      isName ? `No hay ningún producto llamado “${text}”. ¿Registrarlo como producto nuevo? Quedará pendiente hasta que el dueño lo apruebe.`
        : `El código ${text} no está registrado. ¿Registrarlo? Quedará pendiente hasta que el dueño lo apruebe.`,
      "Registrar");
    if (ok) openNewForm(isName ? "" : text, isName ? text : "");
  }

  async function addCurrent() {
    const p = invProduct;
    if (!p) return;
    const qty = parseQty($("invQty").value);
    if (!qty) { $("invQty").classList.add("invalid"); $("invQty").focus(); return toast("Escribe la cantidad", "err"); }
    const unit = getRadio("invUnit");
    addCount(p, qty, unit);
    toast(`Producto agregado: ${p.name} ${fmtQty(qty, unit)}`, "ok");
    invProduct = null;
    $("invCurrent").hidden = true;
    $("iBarcode").value = "";
    $("iBarcode").focus();
  }

  function addCount(p, qty, unit) {
    const ev = { id: uid(), type: "count", code: keyOf(p), name: p.name, unit, qty: round3(qty), at: Date.now() };
    mine.unshift({ ev: ev.id, code: ev.code, name: p.name, unit, qty: ev.qty, cost: costFor(p, unit), at: ev.at, sent: false });
    saveMine();
    renderMine(ev.id);
    queueEvent(ev);
  }

  onCodeEntered($("iBarcode"), lookupForInventory);
  attachSearch($("iBarcode"), (p) => { $("iBarcode").value = ""; showForInventory(p); });
  $("scanInventory").addEventListener("click", () => openScanner((code) => { $("iBarcode").value = code; lookupForInventory(code); }));

  // Registrar producto nuevo (pendiente)
  function openNewForm(code, name) {
    const f = $("newForm");
    f.reset();
    f.querySelectorAll(".invalid").forEach((i) => i.classList.remove("invalid"));
    $("nBarcode").value = code;
    $("nName").value = name;
    f.hidden = false;
    f.scrollIntoView({ behavior: "smooth", block: "start" });
    (name ? $("nCost") : $("nName")).focus();
  }
  function closeNewForm() { $("newForm").hidden = true; $("iBarcode").value = ""; }
  $("newCancel").addEventListener("click", closeNewForm);
  $("newForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const barcode = cleanCode($("nBarcode").value);
    const name = $("nName").value.trim();
    const qty = parseQty($("nQty").value);
    const qtyText = $("nQty").value.trim();
    const checks = [[$("nName"), !!name], [$("nCost"), $("nCost").value.trim() !== ""], [$("nPrice"), $("nPrice").value.trim() !== ""], [$("nQty"), !qtyText || qty > 0]];
    let bad = null;
    checks.forEach(([el, ok]) => { el.classList.toggle("invalid", !ok); if (!ok && !bad) bad = el; });
    if (bad) { bad.focus(); return toast("Completa los campos marcados", "err"); }
    if (barcode && findByCode(barcode)) { $("nBarcode").classList.add("invalid"); return toast("Ya existe un producto con ese código", "err"); }
    const unitQty = getRadio("nQtyUnit");
    const pack = parseMoney($("nPack").value) || null;
    if (qty && unitQty === "Paq" && !pack) { $("nPack").classList.add("invalid"); $("nPack").focus(); return toast("Para contar por paquete escribe el valor por paquete", "err"); }
    const prod = {
      id: `P-${conn?.id || "x"}-${uid()}`, barcode, name, unit: getRadio("nUnit"),
      cost: parseMoney($("nCost").value), price: parseMoney($("nPrice").value),
      wholesale: parseMoney($("nWholesale").value) || null, packValue: pack, by: conn?.name,
    };
    queueEvent({ type: "product", id: uid(), pid: prod.id, barcode, name, unit: prod.unit, cost: prod.cost, price: prod.price, wholesale: prod.wholesale, packValue: prod.packValue, at: Date.now() });
    // Disponible de una vez en este celular (marcado como por aprobar)
    catalog.pending = (catalog.pending || []).concat([prod]);
    index = null;
    saveCatalog();
    if (qty) {
      addCount({ ...prod, pend: true }, qty, unitQty);
      toast(`Producto agregado: ${name} (por aprobar)`, "ok");
    } else {
      toast(`Solicitud enviada: ${name} (por aprobar)`, "ok");
    }
    closeNewForm();
    $("iBarcode").focus();
  });
  document.querySelectorAll("#newForm input").forEach((i) => i.addEventListener("input", () => i.classList.remove("invalid")));

  function renderMine(flashEv) {
    const total = mine.reduce((s, m) => s + (m.cost || 0) * m.qty, 0);
    const units = { U: 0, Kg: 0, Paq: 0 };
    mine.forEach((m) => (units[m.unit] = (units[m.unit] || 0) + m.qty));
    $("mineTotal").textContent = fmtMoney(round2(total));
    $("mineCount").textContent = num.format(mine.length);
    $("mineUnits").textContent = ["U", "Kg", "Paq"].filter((u) => units[u]).map((u) => fmtQty(units[u], u)).join(" · ");
    $("mineList").innerHTML = mine.length
      ? mine.slice(0, 200).map((m) => `<li class="${m.ev === flashEv ? "flash" : ""}">
          <span class="name">${esc(m.name)}</span>
          <span class="st ${m.sent ? "sent" : "wait"}">${m.sent ? "✓ Enviado" : "En espera"}</span>
          <span class="muted">${fmtQty(m.qty, m.unit)} · ${fmtMoney(round2((m.cost || 0) * m.qty))}</span>
          <span class="muted" style="text-align:right">${new Date(m.at).toLocaleTimeString("es-CO", { hour: "numeric", minute: "2-digit" })}</span>
        </li>`).join("")
      : `<li class="empty card" style="display:block">Escanea o busca un producto para empezar a contar</li>`;
    $("mineClear").disabled = mine.length === 0;
  }
  $("mineClear").addEventListener("click", async () => {
    const waitingCount = mine.filter((m) => !m.sent).length;
    const ok = await confirmDialog(`¿Borrar tu lista? Esto no quita nada del inventario del celular principal.${waitingCount ? ` Los ${waitingCount} registros en espera se seguirán enviando.` : ""}`, "Borrar lista");
    if (!ok) return;
    mine = [];
    saveMine();
    renderMine();
  });

  // ---------------------------------------------------------------------------
  // Conexión
  // ---------------------------------------------------------------------------
  function renderConn() {
    if (!conn) return;
    const rows = [
      ["Nombre", esc(conn.name)],
      ["Permiso", conn.role === "editor" ? "Editor: consulta, cuenta y cambia precios" : "Contador: consulta y cuenta"],
      ["Estado", online() ? "Conectado" : "Sin conexión"],
      ["Celular principal", `${esc(conn.host)}`],
      ["Productos", num.format((catalog.products || []).length)],
      ["Precios actualizados", catalog.at ? fmtTime(catalog.at) : "—"],
      ["Por enviar", num.format(queue.length)],
    ];
    $("connInfo").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  }
  $("syncNow").addEventListener("click", async () => {
    $("syncNow").disabled = true;
    fails = 1; // si falla, buscar de una vez el celular principal en el WiFi
    await tick();
    $("syncNow").disabled = false;
    toast(online() ? "Sincronizado" : "No se encontró el celular principal en este WiFi", online() ? "ok" : "err");
  });
  $("unpair").addEventListener("click", async () => {
    const n = queue.length;
    const ok = await confirmDialog(n ? `Hay ${n} registros que no se han enviado y se perderán. ¿Desvincular de todas formas?` : "¿Desvincular este celular del celular principal?", "Desvincular");
    if (!ok) return;
    conn = null;
    queue = [];
    mine = [];
    ls.del("w-conn");
    saveQueue();
    saveMine();
    catalog = { version: 0, products: [], pending: [], at: 0 };
    index = null;
    saveCatalog();
    showSetup();
  });

  // ---------------------------------------------------------------------------
  // Inicio
  // ---------------------------------------------------------------------------
  window.__back = () => {
    if (suggestBox) { closeSuggest(); return true; }
    if (!$("scanner").hidden) { closeScanner(); return true; }
    if (!$("confirm").hidden) { $("confirmNo").click(); return true; }
    if (!$("newForm").hidden) { closeNewForm(); return true; }
    if (conn && currentView !== "inventario") { showView("inventario"); return true; }
    return false;
  };
  window.__toast = toast;
  window.__resume = () => tick();

  (async () => {
    await loadCatalog().catch(() => {});
    if (!Net) {
      $("setupText").textContent = "Esta pantalla funciona solo en la app Inventario Trabajador para Android.";
      $("scanQr").hidden = true;
    }
    if (conn) { showView("inventario"); renderMine(); tick(); } else showSetup();
    renderNet();
    setInterval(() => { if (!document.hidden) tick(); }, 4000);
    setInterval(renderNet, 5000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
  })();
})();
