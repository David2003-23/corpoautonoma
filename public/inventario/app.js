/* Inventario — registro, consulta e inventario por código de barras.
 * Todo se guarda en el propio teléfono (IndexedDB); no requiere servidor. */
(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const money = new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 2, minimumFractionDigits: 0 });
  const num = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 2 });
  const numQty = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 3 });
  const fmtMoney = (v) => money.format(Number(v) || 0);
  const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
  /** Unidad de conteo: U (unidad), Kg (kilogramo) o Paq (paquete/paca). */
  const UNIT_LABEL = { U: "U", Kg: "Kg", Paq: "Paq" };
  const fmtQty = (q, unit) => `${numQty.format(round3(q))} ${UNIT_LABEL[unit] || "U"}`;
  const qtyInputValue = (q) => numQty.format(round3(q)).replace(/\./g, "");
  /** Unidad de venta del producto (U o Kg). */
  const unitOf = (x) => (x && x.unit === "Kg" ? "Kg" : "U");
  /** Unidad de una fila del inventario (U, Kg o Paq). */
  const rowUnit = (r) => (r && (r.unit === "Kg" || r.unit === "Paq") ? r.unit : "U");
  const perUnit = (unit) => (unit === "Kg" ? "por Kg" : "por unidad");
  /** Valor por paquete/paca registrado en el producto (se usa al contar por paquetes). */
  const packCostOf = (p) => (p?.packValue > 0 ? p.packValue : 0);
  const hasPack = (p) => packCostOf(p) > 0;
  /** Costo según la unidad con la que se cuenta en el inventario. */
  const costFor = (p, unit) => (unit === "Paq" ? packCostOf(p) : p?.cost || 0);
  const rowId = (barcode, unit) => `${barcode}|${unit}`;
  // Productos sin código de barras (importados o a granel) reciben un código interno "SC-0001"
  const isNoCode = (code) => /^SC-\d+$/.test(code || "");
  const codeLabel = (code) => (isNoCode(code) ? `Sin código (${code})` : code);
  // Productos registrados por trabajadores que esperan aprobación: "P-<celular>-<n>"
  const isPendingId = (code) => /^P-/.test(code || "");
  const codeHtml = (code) => (isNoCode(code) ? `<span class="code-none">Sin código</span>` : isPendingId(code) ? `<span class="code-none">Sin código aún</span>` : esc(code));
  /** "Juan 3 · Ana 2,5" a partir de { Juan: 3, Ana: 2.5 } */
  const byText = (by) => Object.entries(by || {}).filter(([, q]) => q > 0).map(([n, q]) => `${n} ${numQty.format(round3(q))}`).join(" · ");
  const hasWorkers = (by) => Object.keys(by || {}).some((k) => k !== OWNER);

  /** Convierte "12.500" o "12500" en 12500 (pesos enteros). */
  const parseMoney = (s) => Number(String(s ?? "").replace(/\D/g, "")) || 0;
  /** Convierte "2,5" o "2.5" en 2.5 */
  const parseQty = (s) => {
    const n = Number(String(s ?? "").trim().replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const cleanCode = (s) => String(s ?? "").trim();
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  /** Minúsculas y sin tildes, para buscar "cafe" y encontrar "Café". */
  const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
  const fmtBytes = (b) => {
    if (b < 1024) return `${b} B`;
    if (b < 1024 ** 2) return `${num.format(round2(b / 1024))} KB`;
    if (b < 1024 ** 3) return `${num.format(round2(b / 1024 ** 2))} MB`;
    return `${num.format(round2(b / 1024 ** 3))} GB`;
  };
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const getRadio = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value || "U";
  const setRadio = (name, value) => {
    const r = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (r) r.checked = true;
  };
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* sin almacenamiento */ } },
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
    try {
      const ctx = (feedback.ctx ||= new (window.AudioContext || window.webkitAudioContext)());
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 1150;
      g.gain.setValueAtTime(0.08, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.12);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + 0.13);
    } catch { /* sin sonido */ }
  }

  // ---------------------------------------------------------------------------
  // Base de datos local (IndexedDB)
  // ---------------------------------------------------------------------------
  const DB_NAME = "inventario-db";
  let dbPromise;
  function db() {
    return (dbPromise ||= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 3);
      req.onupgradeneeded = (ev) => {
        const d = req.result;
        const t = req.transaction;
        if (!d.objectStoreNames.contains("products")) d.createObjectStore("products", { keyPath: "barcode" });
        // v3: productos que registran los trabajadores y esperan aprobación
        if (!d.objectStoreNames.contains("pending")) d.createObjectStore("pending", { keyPath: "id" });
        if (!d.objectStoreNames.contains("inventory")) {
          d.createObjectStore("inventory", { keyPath: "id" });
        } else if (ev.oldVersion < 2) {
          // v1 → v2: el inventario pasa a identificarse por código + unidad,
          // para poder contar el mismo producto por unidades y por paquetes.
          const get = t.objectStore("inventory").getAll();
          get.onsuccess = () => {
            const rows = get.result || [];
            d.deleteObjectStore("inventory");
            const inv = d.createObjectStore("inventory", { keyPath: "id" });
            rows.forEach((r) => inv.put({ ...r, unit: rowUnit(r), id: rowId(r.barcode, rowUnit(r)) }));
          };
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      const r = fn(s);
      if (r && "onsuccess" in r) r.onsuccess = () => (result = r.result);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const store = (name, key = "barcode") => ({
    get: (k) => tx(name, "readonly", (s) => s.get(k)),
    all: () => tx(name, "readonly", (s) => s.getAll()),
    keys: () => tx(name, "readonly", (s) => s.getAllKeys()),
    count: () => tx(name, "readonly", (s) => s.count()),
    put: (v) => tx(name, "readwrite", (s) => s.put(v)),
    putMany: (list) => tx(name, "readwrite", (s) => { list.forEach((v) => s.put(v)); }),
    del: (k) => tx(name, "readwrite", (s) => s.delete(k)),
    clear: () => tx(name, "readwrite", (s) => s.clear()),
    replace: (oldKey, v) => tx(name, "readwrite", (s) => { if (oldKey !== v[key]) s.delete(oldKey); return s.put(v); }),
  });
  const Products = store("products");
  const Inventory = store("inventory", "id");
  const Pending = store("pending", "id");
  /** Filas del inventario de un producto (puede tener una por U, Kg y Paq). */
  const rowsOf = async (barcode) => (await Inventory.all()).filter((r) => r.barcode === barcode);

  // Pedir almacenamiento persistente para que el navegador no borre los datos.
  navigator.storage?.persist?.().catch(() => {});

  // Índice en memoria de productos (sin fotos) para búsquedas rápidas por nombre.
  let productIndex = null;
  async function getIndex() {
    if (productIndex) return productIndex;
    const all = await Products.all();
    productIndex = all
      .map((p) => ({ barcode: p.barcode, name: p.name, n: norm(p.name), cost: p.cost, price: p.price, unit: unitOf(p), pack: hasPack(p) }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
    return productIndex;
  }
  const invalidateIndex = () => { productIndex = null; schedulePush(); };

  // Conexión con trabajadores (solo en la app Android del celular principal)
  const Sync = window.AndroidSync?.syncStatus ? window.AndroidSync : null;
  const OWNER = "Principal";
  let syncEnabled = false;
  let pushTimer = null;
  /** Envía al servidor local la lista de productos (sin fotos) para los trabajadores. */
  function schedulePush() {
    if (!Sync || !syncEnabled) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushCatalog, 400);
  }
  async function pushCatalog() {
    if (!Sync || !syncEnabled) return;
    const prods = (await Products.all()).map((p) => ({
      barcode: p.barcode, name: p.name, unit: unitOf(p), cost: p.cost || 0, price: p.price || 0,
      wholesale: p.wholesale || null, packValue: p.packValue || null,
    }));
    const pend = (await Pending.all()).map(({ id, barcode, name, unit, cost, price, wholesale, packValue, by }) =>
      ({ id, barcode, name, unit, cost, price, wholesale, packValue, by }));
    Sync.syncSetCatalog(JSON.stringify(prods), JSON.stringify(pend));
  }

  function searchIndex(index, q, limit = 8) {
    const nq = norm(q);
    if (!nq) return [];
    const words = nq.split(/\s+/);
    const out = [];
    for (const p of index) {
      if (p.barcode.includes(nq) || words.every((w) => p.n.includes(w))) {
        out.push(p);
        if (out.length >= limit) break;
      }
    }
    // Primero los que empiezan con lo escrito
    return out.sort((a, b) => (b.n.startsWith(nq) ? 1 : 0) - (a.n.startsWith(nq) ? 1 : 0));
  }

  // ---------------------------------------------------------------------------
  // Fotos: se guardan como imagen comprimida (Blob) y se muestran con URLs locales
  // ---------------------------------------------------------------------------
  const PHOTO_MAX_SIDE = 640;
  const PHOTO_QUALITY = 0.72;
  const photoUrls = new Map(); // barcode -> { key, url }

  function photoSrc(p) {
    if (!p?.photo) return "";
    if (typeof p.photo === "string") return p.photo; // foto antigua (texto)
    const key = `${p.updatedAt}|${p.photo.size}`;
    const cached = photoUrls.get(p.barcode);
    if (cached?.key === key) return cached.url;
    if (cached) URL.revokeObjectURL(cached.url);
    const url = URL.createObjectURL(p.photo);
    photoUrls.set(p.barcode, { key, url });
    return url;
  }
  const photoBytes = (photo) => (!photo ? 0 : typeof photo === "string" ? Math.round(photo.length * 0.75) : photo.size || 0);

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }
  const canvasToBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));

  /** Reduce la imagen a 640 px y la guarda en WebP (o JPEG si el equipo no soporta WebP). */
  async function compressImage(source) {
    const isBlob = source instanceof Blob;
    const url = isBlob ? URL.createObjectURL(source) : source;
    try {
      const img = await loadImage(url);
      const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      let blob = await canvasToBlob(c, "image/webp", PHOTO_QUALITY);
      if (!blob || blob.type !== "image/webp") blob = await canvasToBlob(c, "image/jpeg", PHOTO_QUALITY);
      if (!blob) throw new Error("No se pudo comprimir");
      return blob;
    } finally {
      if (isBlob) URL.revokeObjectURL(url);
    }
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function dataURLToBlob(dataUrl) {
    const [head, b64] = dataUrl.split(",");
    const type = (head.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  // ---------------------------------------------------------------------------
  // Guardar archivos (PDF y copias): descarga en el navegador o nativo en la app Android
  // ---------------------------------------------------------------------------
  const isAndroidApp = !!window.AndroidApp?.fileBegin;

  /** parts: textos o Blobs. action: "view" (abrir) o "share" (compartir) en Android. */
  async function saveFile(parts, fileName, mime, action, onProgress) {
    if (isAndroidApp) {
      const id = window.AndroidApp.fileBegin(fileName, mime);
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (typeof part === "string") window.AndroidApp.fileAppendText(id, part);
        else window.AndroidApp.fileAppendBase64(id, (await blobToDataURL(part)).split(",")[1] || "");
        onProgress?.((i + 1) / parts.length);
        if (i % 20 === 0) await new Promise((r) => setTimeout(r)); // no congelar la pantalla
      }
      window.AndroidApp.fileEnd(id, action);
      return;
    }
    const blob = new Blob(parts, { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------------------------------------------------------------------------
  // Navegación
  // ---------------------------------------------------------------------------
  const TITLES = { registrar: "Registrar producto", consultar: "Consultar", inventario: "Inventario", datos: "Datos y respaldo" };
  let currentView = "registrar";
  function showView(name) {
    currentView = name;
    closeSuggest();
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
    $("viewTitle").textContent = name === "registrar" && $("editingId").value ? "Editar producto" : TITLES[name];
    window.scrollTo({ top: 0 });
    if (name === "consultar") renderProductList();
    if (name === "inventario") renderInventory();
    if (name === "datos") { renderStorage(); renderWorkers(); }
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));

  // ---------------------------------------------------------------------------
  // Escáner de código de barras (cámara)
  // ---------------------------------------------------------------------------
  let scanner = null;
  let scanCallback = null;
  let scanning = false;

  async function openScanner(onCode) {
    if (!window.Html5Qrcode) return toast("El escáner aún se está cargando, intenta de nuevo", "err");
    closeSuggest();
    scanCallback = onCode;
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
          qrbox: (w, h) => ({ width: Math.floor(Math.min(w * 0.85, 360)), height: Math.floor(Math.min(h * 0.45, 170)) }),
          aspectRatio: 1.333,
        },
        (text) => {
          if (!scanning) return;
          scanning = false;
          feedback();
          const cb = scanCallback;
          closeScanner().then(() => cb?.(cleanCode(text)));
        },
        () => {}
      );
      scanning = true;
      $("scanMsg").textContent = "Centra el código dentro del recuadro";
    } catch (err) {
      console.error(err);
      $("scanMsg").textContent = "No se pudo abrir la cámara. Revisa los permisos o escribe el código a mano.";
    }
  }
  async function closeScanner() {
    scanning = false;
    $("scanner").hidden = true;
    try { if (scanner?.isScanning) await scanner.stop(); } catch { /* ya detenido */ }
  }
  $("closeScanner").addEventListener("click", closeScanner);
  $("scanner").addEventListener("click", (e) => e.target === $("scanner") && closeScanner());

  // Botones de escaneo junto a cada campo de código
  document.querySelectorAll("[data-scan]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.scan);
      openScanner((code) => {
        input.value = code;
        input.dispatchEvent(new CustomEvent("scanned"));
      });
    });
  });

  /** Ejecuta handler al escanear con la cámara o al presionar Enter (sirve también para lectores USB/Bluetooth). */
  function onCodeEntered(input, handler) {
    input.addEventListener("scanned", () => handler(cleanCode(input.value)));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); handler(cleanCode(input.value)); }
    });
  }

  // ---------------------------------------------------------------------------
  // Búsqueda por nombre con sugerencias (Consultar e Inventario)
  // ---------------------------------------------------------------------------
  let suggestBox = null;
  function closeSuggest() {
    suggestBox?.remove();
    suggestBox = null;
  }
  function highlight(name, q) {
    const words = norm(q).split(/\s+/).filter(Boolean);
    const n = norm(name);
    const marks = new Array(name.length).fill(false);
    words.forEach((w) => {
      let i = n.indexOf(w);
      while (i >= 0) { for (let k = i; k < i + w.length; k++) marks[k] = true; i = n.indexOf(w, i + 1); }
    });
    let out = "";
    let open = false;
    for (let i = 0; i < name.length; i++) {
      if (marks[i] && !open) { out += "<mark>"; open = true; }
      if (!marks[i] && open) { out += "</mark>"; open = false; }
      out += esc(name[i]);
    }
    return open ? out + "</mark>" : out;
  }

  /** Muestra sugerencias mientras se escribe; al tocar una llama onPick(barcode). */
  function attachSearch(input, onPick) {
    let timer;
    // Al presionar Enter o escanear, cancelar sugerencias pendientes (evita que se abran después)
    const cancel = () => { clearTimeout(timer); closeSuggest(); };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") cancel(); });
    input.addEventListener("scanned", cancel);
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = input.value.trim();
        // Si son solo números, probablemente es un código: no molestar con sugerencias hasta 3 dígitos
        if (q.length < 2 || (/^\d+$/.test(q) && q.length < 3)) return closeSuggest();
        const results = searchIndex(await getIndex(), q);
        if (input.value.trim() !== q || document.activeElement !== input) return;
        closeSuggest();
        suggestBox = document.createElement("ul");
        suggestBox.className = "suggest";
        suggestBox.innerHTML = results.length
          ? results.map((p) => `<li><button type="button" data-pick="${esc(p.barcode)}">
              <span class="s-name">${highlight(p.name, q)}</span>
              <span class="muted">${isNoCode(p.barcode) ? "Sin código" : esc(p.barcode)} · ${fmtMoney(p.cost)} ${perUnit(p.unit)}${p.pack ? " · tiene paquete" : ""}</span>
            </button></li>`).join("")
          : `<li class="s-empty">Ningún producto coincide con “${esc(q)}”</li>`;
        suggestBox.addEventListener("click", (e) => {
          const b = e.target.closest("[data-pick]");
          if (!b) return;
          closeSuggest();
          onPick(b.dataset.pick);
        });
        input.closest(".suggest-wrap").appendChild(suggestBox);
      }, 120);
    });
  }
  document.addEventListener("click", (e) => {
    if (suggestBox && !e.target.closest(".suggest-wrap")) closeSuggest();
  });

  /** Resuelve lo escrito: código exacto, o un único producto que coincida por nombre. */
  async function resolveTyped(text) {
    if (!text) return { status: "empty" };
    const exact = await Products.get(text);
    if (exact) return { status: "found", product: exact };
    const results = searchIndex(await getIndex(), text, 50);
    if (results.length === 1) return { status: "found", product: await Products.get(results[0].barcode) };
    if (results.length > 1) return { status: "many" };
    // Con espacios o sin números es un nombre; si no, se trata como código de barras
    return { status: /\s/.test(text) || !/\d/.test(text) ? "noname" : "nocode" };
  }

  // ---------------------------------------------------------------------------
  // Campos de dinero con separador de miles
  // ---------------------------------------------------------------------------
  document.querySelectorAll("input.money").forEach((inp) => {
    inp.addEventListener("input", () => {
      const v = parseMoney(inp.value);
      inp.value = inp.value.trim() === "" ? "" : num.format(v);
      updateMargin();
    });
  });
  const setMoneyInput = (inp, v) => (inp.value = v || v === 0 ? num.format(Math.round(v)) : "");

  function updateMargin() {
    const cost = parseMoney($("fCost").value);
    const price = parseMoney($("fPrice").value);
    if (!cost || !price) return ($("marginHint").textContent = "");
    const gain = price - cost;
    const pct = (gain / cost) * 100;
    const per = getRadio("fUnit") === "Kg" ? "kilogramo" : "unidad";
    $("marginHint").textContent = `Ganancia por ${per}: ${fmtMoney(gain)} (${num.format(round2(pct))} %)`;
  }

  function updateUnitLabels() {
    const kg = getRadio("fUnit") === "Kg";
    $("costLabel").textContent = kg ? "Valor de costo (por Kg)" : "Valor de costo";
    $("priceLabel").textContent = kg ? "Valor de venta (por Kg)" : "Valor de venta";
    updateMargin();
  }
  document.querySelectorAll('input[name="fUnit"]').forEach((r) => r.addEventListener("change", updateUnitLabels));

  // ---------------------------------------------------------------------------
  // Foto en el formulario
  // ---------------------------------------------------------------------------
  let currentPhoto = null;
  let previewUrl = null;

  function setPhoto(photo) {
    currentPhoto = photo || null;
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
    $("photoPreview").hidden = !currentPhoto;
    $("photoEmpty").hidden = !!currentPhoto;
    $("removePhoto").hidden = !currentPhoto;
    if (!currentPhoto) return $("photoPreview").removeAttribute("src");
    if (typeof currentPhoto === "string") $("photoPreview").src = currentPhoto;
    else $("photoPreview").src = previewUrl = URL.createObjectURL(currentPhoto);
  }

  $("fPhoto").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try { setPhoto(await compressImage(file)); }
    catch { toast("No se pudo cargar la foto", "err"); }
    e.target.value = "";
  });
  $("removePhoto").addEventListener("click", () => setPhoto(null));

  function openPhoto(src) {
    if (!src) return;
    $("photoBig").src = src;
    $("photoView").hidden = false;
  }
  $("photoView").addEventListener("click", () => ($("photoView").hidden = true));

  // ---------------------------------------------------------------------------
  // Registrar / editar producto
  // ---------------------------------------------------------------------------
  const form = $("productForm");

  let approvingPending = null;
  function resetForm() {
    form.reset();
    approvingPending = null;
    $("editBannerText").textContent = "Editando producto";
    $("editingId").value = "";
    $("editBanner").hidden = true;
    $("saveBtn").textContent = "Guardar producto";
    $("marginHint").textContent = "";
    form.querySelectorAll(".invalid").forEach((i) => i.classList.remove("invalid"));
    setPhoto(null);
    updateUnitLabels();
    if (currentView === "registrar") $("viewTitle").textContent = TITLES.registrar;
  }

  function loadIntoForm(p) {
    resetForm();
    $("editingId").value = p.barcode;
    $("fBarcode").value = p.barcode;
    $("fName").value = p.name;
    setRadio("fUnit", unitOf(p));
    setMoneyInput($("fCost"), p.cost);
    setMoneyInput($("fPrice"), p.price);
    setMoneyInput($("fWholesale"), p.wholesale || null);
    setMoneyInput($("fPackValue"), p.packValue || null);
    setPhoto(p.photo);
    updateUnitLabels();
    $("editBanner").hidden = false;
    $("saveBtn").textContent = "Guardar cambios";
  }

  async function editProduct(barcode) {
    const p = await Products.get(barcode);
    if (!p) return toast("Producto no encontrado", "err");
    loadIntoForm(p);
    showView("registrar");
  }

  function goRegister(code) {
    resetForm();
    $("fBarcode").value = code;
    showView("registrar");
    $("fName").focus();
  }

  $("cancelEdit").addEventListener("click", () => {
    const back = approvingPending ? "inventario" : "consultar";
    resetForm();
    showView(back);
  });

  onCodeEntered($("fBarcode"), async (code) => {
    if (!code) return;
    const editing = $("editingId").value;
    if (code === editing) return;
    const existing = await Products.get(code);
    if (existing) {
      const ok = await confirmDialog(`El código ${code} ya está registrado como "${existing.name}". ¿Quieres editarlo?`, "Editar");
      if (ok) loadIntoForm(existing);
      else $("fBarcode").value = editing || "";
      return;
    }
    $("fName").focus();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    let barcode = cleanCode($("fBarcode").value);
    const name = $("fName").value.trim();
    const cost = parseMoney($("fCost").value);
    const price = parseMoney($("fPrice").value);
    const unit = getRadio("fUnit");
    const checks = [[$("fName"), !!name], [$("fCost"), $("fCost").value.trim() !== ""], [$("fPrice"), $("fPrice").value.trim() !== ""]];
    let firstBad = null;
    checks.forEach(([el, ok]) => { el.classList.toggle("invalid", !ok); if (!ok && !firstBad) firstBad = el; });
    if (firstBad) { firstBad.focus(); return toast("Completa los campos marcados", "err"); }

    const editing = $("editingId").value;
    if (!barcode) {
      const ok = await confirmDialog("Este producto no tiene código de barras. ¿Guardarlo sin código? Podrás encontrarlo buscando por el nombre.", "Guardar sin código");
      if (!ok) { $("fBarcode").focus(); return; }
      barcode = isNoCode(editing) ? editing : await nextNoCode();
    }
    if (barcode !== editing && (await Products.get(barcode))) {
      $("fBarcode").classList.add("invalid");
      return toast("Ya existe un producto con ese código", "err");
    }

    const prev = editing ? await Products.get(editing) : null;
    const product = {
      barcode, name, cost, price, unit,
      wholesale: parseMoney($("fWholesale").value) || null,
      packValue: parseMoney($("fPackValue").value) || null,
      photo: currentPhoto,
      createdAt: prev?.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    const approving = approvingPending;
    try {
      await Products.replace(editing || barcode, product);
      // Si el producto está en el inventario en curso, actualizar nombre/costo/código
      if (editing) await syncInventory(editing, product);
      // Producto de un trabajador revisado y aprobado
      if (approving) await finalizePending(approving, product);
    } catch (err) {
      console.error(err);
      return toast("No se pudo guardar. ¿Memoria llena?", "err");
    }
    invalidateIndex();
    toast(approving ? `"${name}" aprobado y guardado` : editing ? "Cambios guardados" : "Producto guardado", "ok");
    resetForm();
    if (approving) { renderPending(); showView("inventario"); return; }
    // Si el producto editado se estaba mostrando en Consultar, mostrarlo ya actualizado
    if (editing && $("queryResult").dataset.code === editing) {
      showProduct(product);
      if ($("qBarcode").value.trim() === editing || norm($("qBarcode").value) === norm(prev?.name)) $("qBarcode").value = isNoCode(barcode) ? name : barcode;
    }
    if (editing) showView("consultar");
    else $("fBarcode").focus();
  });

  form.querySelectorAll("input").forEach((i) => i.addEventListener("input", () => i.classList.remove("invalid")));

  /** Siguiente código interno libre para productos sin código de barras. */
  async function nextNoCode() {
    let max = 0;
    (await Products.keys()).forEach((k) => { const m = /^SC-(\d+)$/.exec(k); if (m) max = Math.max(max, Number(m[1])); });
    return `SC-${String(max + 1).padStart(4, "0")}`;
  }

  /** Actualiza las filas del inventario de un producto editado (nombre, código y costos). */
  async function syncInventory(oldCode, p) {
    const rows = await rowsOf(oldCode);
    for (const r of rows) {
      const unit = rowUnit(r);
      const updated = { ...r, barcode: p.barcode, name: p.name, cost: costFor(p, unit) || r.cost, id: rowId(p.barcode, unit) };
      await Inventory.replace(r.id, updated);
    }
  }

  async function deleteProduct(barcode) {
    const p = await Products.get(barcode);
    if (!p) return;
    const ok = await confirmDialog(`¿Eliminar "${p.name}"? Esta acción no se puede deshacer.`, "Eliminar");
    if (!ok) return;
    await Products.del(barcode);
    invalidateIndex();
    const cached = photoUrls.get(barcode);
    if (cached) { URL.revokeObjectURL(cached.url); photoUrls.delete(barcode); }
    toast("Producto eliminado", "ok");
    if ($("queryResult").dataset.code === barcode) $("queryResult").innerHTML = "";
    renderProductList();
  }

  // ---------------------------------------------------------------------------
  // Consultar
  // ---------------------------------------------------------------------------
  const ICON_BOX = '<svg viewBox="0 0 24 24"><path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/></svg>';
  const ICON_EDIT = '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';
  const ICON_DEL = '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
  const thumb = (p, cls = "") =>
    p.photo
      ? `<img class="thumb ${cls}" src="${photoSrc(p)}" alt="" loading="lazy" data-photo="${esc(p.barcode)}" />`
      : `<div class="thumb ${cls}">${ICON_BOX}</div>`;

  function showProduct(p) {
    const box = $("queryResult");
    box.dataset.code = p.barcode;
    const gain = p.price - p.cost;
    const unit = unitOf(p);
    box.innerHTML = `<div class="card result">
      ${thumb(p)}
      <div>
        <h3>${esc(p.name)}</h3>
        <span class="muted">${codeHtml(p.barcode)} · se vende por ${unit === "Kg" ? "kilogramo" : "unidad"}</span>
        <dl class="kv">
          <dt>Costo</dt><dd>${fmtMoney(p.cost)}${unit === "Kg" ? " /Kg" : ""}</dd>
          <dt>Venta</dt><dd>${fmtMoney(p.price)}${unit === "Kg" ? " /Kg" : ""}</dd>
          <dt>Ganancia</dt><dd>${fmtMoney(gain)}${p.cost ? ` · ${num.format(round2((gain / p.cost) * 100))} %` : ""}</dd>
          ${p.wholesale ? `<dt>Por mayor</dt><dd>${fmtMoney(p.wholesale)}</dd>` : ""}
          ${p.packValue ? `<dt>Por paquete/paca</dt><dd>${fmtMoney(p.packValue)}</dd>` : ""}
        </dl>
      </div>
      <div class="row-actions">
        <button class="btn ghost" data-edit="${esc(p.barcode)}">${ICON_EDIT} Editar</button>
        <button class="btn danger-soft" data-del="${esc(p.barcode)}">${ICON_DEL} Eliminar</button>
      </div>
    </div>`;
  }

  function clearQueryResult() {
    $("queryResult").innerHTML = "";
    $("queryResult").dataset.code = "";
  }

  async function runQuery(text) {
    const box = $("queryResult");
    closeSuggest();
    const r = await resolveTyped(text);
    if (r.status === "empty") return;
    if (r.status === "found") return showProduct(r.product);
    if (r.status === "many") return toast("Hay varios productos con ese nombre, elige uno de la lista");
    box.dataset.code = "";
    if (r.status === "noname") {
      box.innerHTML = `<div class="card empty">No hay ningún producto con el nombre <strong>${esc(text)}</strong>.</div>`;
      return;
    }
    box.innerHTML = `<div class="card empty">
      <div>No hay ningún producto con el código <strong>${esc(text)}</strong>.</div>
      <button class="btn ghost" id="registerFromQuery">Registrarlo ahora</button>
    </div>`;
    $("registerFromQuery").onclick = () => goRegister(text);
  }

  onCodeEntered($("qBarcode"), runQuery);
  // Al borrar el texto (o tocar la "x" del buscador) se quita el producto mostrado
  $("qBarcode").addEventListener("input", () => {
    if ($("qBarcode").value.trim() === "") clearQueryResult();
  });
  attachSearch($("qBarcode"), async (code) => {
    const p = await Products.get(code);
    if (p) { $("qBarcode").value = p.name; showProduct(p); }
  });
  $("scanQuery").addEventListener("click", () => openScanner((code) => { $("qBarcode").value = code; runQuery(code); }));

  // Lista de productos (por páginas, para que sea rápida aunque haya miles)
  const PAGE = 50;
  let listLimit = PAGE;
  async function renderProductList() {
    const index = await getIndex();
    $("productCount").textContent = num.format(index.length);
    const q = $("searchList").value.trim();
    const list = q ? searchIndex(index, q, Infinity) : index;
    const shown = list.slice(0, listLimit);
    const products = await Promise.all(shown.map((p) => Products.get(p.barcode)));
    $("productList").innerHTML = shown.length
      ? products.filter(Boolean).map((p) => `<li>
          ${thumb(p, "sm")}
          <div class="info">
            <div class="name">${esc(p.name)}</div>
            <div class="muted">${codeHtml(p.barcode)}${unitOf(p) === "Kg" ? " · por Kg" : ""}</div>
            <div class="muted">Costo ${fmtMoney(p.cost)} · Venta ${fmtMoney(p.price)}${p.wholesale ? ` · Mayor ${fmtMoney(p.wholesale)}` : ""}${p.packValue ? ` · Paquete ${fmtMoney(p.packValue)}` : ""}</div>
          </div>
          <div class="mini-actions">
            <button data-edit="${esc(p.barcode)}" aria-label="Editar">${ICON_EDIT}</button>
            <button class="del" data-del="${esc(p.barcode)}" aria-label="Eliminar">${ICON_DEL}</button>
          </div>
        </li>`).join("") +
        (list.length > shown.length
          ? `<li class="empty" style="display:block"><button class="btn ghost more" id="moreProducts">Mostrar más (${num.format(list.length - shown.length)} restantes)</button></li>`
          : "")
      : `<li class="empty" style="display:block">${q ? "Sin resultados" : "Aún no hay productos registrados"}</li>`;
    const more = $("moreProducts");
    if (more) more.onclick = () => { listLimit += PAGE; renderProductList(); };
  }
  $("searchList").addEventListener("input", () => { listLimit = PAGE; renderProductList(); });

  // Delegación de eventos para editar / eliminar / ver foto
  document.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-edit],[data-del],[data-photo]");
    if (!t) return;
    if (t.dataset.edit) editProduct(t.dataset.edit);
    else if (t.dataset.del) deleteProduct(t.dataset.del);
    else if (t.dataset.photo) openPhoto(t.getAttribute("src"));
  });

  // ---------------------------------------------------------------------------
  // Inventario
  // ---------------------------------------------------------------------------
  let invProduct = null;

  function updateCurrentTotal() {
    if (!invProduct) return;
    const qty = parseQty($("invQty").value);
    $("invTotal").value = fmtMoney(round2(costFor(invProduct, getRadio("invUnit")) * qty));
  }
  /** Ajusta etiquetas y costo según la unidad elegida (U, Kg o Paquete). */
  function updateInvUnitUI() {
    const unit = getRadio("invUnit");
    const p = invProduct;
    $("invCostLabel").textContent = unit === "Kg" ? "Costo por Kg" : unit === "Paq" ? "Valor por paquete" : "Costo por unidad";
    if (!p) return;
    $("invCost").value = fmtMoney(costFor(p, unit));
    $("invPackHint").textContent = hasPack(p) ? "" : "Este producto no tiene valor por paquete/paca. Puedes agregarlo en Editar.";
    updateCurrentTotal();
  }
  document.querySelectorAll('input[name="invUnit"]').forEach((r) => r.addEventListener("change", () => {
    updateInvUnitUI();
    $("invQty").focus();
  }));

  async function showForInventory(p) {
    closeSuggest();
    invProduct = p;
    $("invName").textContent = p.name;
    const rows = await rowsOf(p.barcode);
    // Paquete solo se puede elegir si el producto tiene paquete registrado
    const paq = document.querySelector('input[name="invUnit"][value="Paq"]');
    paq.disabled = !hasPack(p);
    const last = rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    let unit = last ? rowUnit(last) : unitOf(p);
    if (unit === "Paq" && !hasPack(p)) unit = unitOf(p);
    setRadio("invUnit", unit);
    const counted = rows.map((r) => fmtQty(r.qty, rowUnit(r))).join(" · ");
    $("invCode").textContent = `${codeLabel(p.barcode)}${counted ? ` · ya contado: ${counted}` : ""}`;
    $("invQty").value = "";
    $("invQty").classList.remove("invalid");
    $("invTotal").value = fmtMoney(0);
    $("invCurrent").hidden = false;
    updateInvUnitUI();
    $("invQty").focus();
  }

  async function lookupForInventory(text) {
    const r = await resolveTyped(text);
    if (r.status === "empty") return;
    if (r.status === "found") return showForInventory(r.product);
    $("invCurrent").hidden = true;
    invProduct = null;
    if (r.status === "many") return toast("Hay varios productos con ese nombre, elige uno de la lista");
    if (r.status === "noname") return toast(`No hay ningún producto llamado “${text}”`, "err");
    closeSuggest();
    const ok = await confirmDialog(`El código ${text} no está registrado. ¿Quieres registrarlo ahora?`, "Registrar");
    if (ok) goRegister(text);
  }

  async function addCurrentToInventory() {
    if (!invProduct) return;
    const qty = parseQty($("invQty").value);
    if (!qty) { $("invQty").classList.add("invalid"); $("invQty").focus(); return toast("Escribe la cantidad", "err"); }
    const unit = getRadio("invUnit");
    const p = invProduct;
    const id = rowId(p.barcode, unit);
    const existing = await Inventory.get(id);
    const by = { ...(existing?.by || {}) };
    by[OWNER] = round3((by[OWNER] || 0) + qty);
    const base = { name: p.name, cost: costFor(p, unit), unit, updatedAt: Date.now(), by };
    const row = existing
      ? { ...existing, ...base, qty: round3(existing.qty + qty) }
      : { id, barcode: p.barcode, ...base, qty: round3(qty), addedAt: Date.now() };
    await Inventory.put(row);
    // Recordar U/Kg en el producto para la próxima vez (el paquete no cambia la unidad de venta)
    if (unit !== "Paq" && unitOf(p) !== unit) {
      await Products.put({ ...p, unit });
      invalidateIndex();
    }
    toast(existing ? `Se sumaron ${fmtQty(qty, unit)} a ${row.name}` : `${row.name}: ${fmtQty(qty, unit)} agregado`, "ok");
    invProduct = null;
    $("invCurrent").hidden = true;
    $("iBarcode").value = "";
    await renderInventory(id);
    $("iBarcode").focus();
  }

  function summarize(rows) {
    let grand = 0;
    const t = { U: 0, Kg: 0, Paq: 0 };
    rows.forEach((r) => {
      grand += r.cost * r.qty;
      t[rowUnit(r)] += r.qty;
    });
    const parts = [];
    if (t.U || (!t.Kg && !t.Paq)) parts.push(fmtQty(t.U, "U"));
    if (t.Kg) parts.push(fmtQty(t.Kg, "Kg"));
    if (t.Paq) parts.push(fmtQty(t.Paq, "Paq"));
    return { grand: round2(grand), units: parts.join(" · ") };
  }
  function renderSummary(rows) {
    const s = summarize(rows);
    $("grandTotal").textContent = fmtMoney(s.grand);
    $("invItems").textContent = num.format(rows.length);
    $("invUnits").textContent = s.units;
  }
  const costCaption = (r) => (rowUnit(r) === "Kg" ? "Costo /Kg" : rowUnit(r) === "Paq" ? "Valor /paquete" : "Costo");

  async function renderInventory(flashId) {
    const rows = (await Inventory.all()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    renderSummary(rows);
    $("invList").innerHTML = rows.length
      ? rows.map((r) => `<li data-row="${esc(r.id)}" class="${r.id === flashId ? "flash" : ""}">
          <div class="inv-row-head">
            <div><div class="name">${esc(r.name)}</div><div class="muted">${codeHtml(r.barcode)}${r.pending ? ` <span class="badge-pend">Por aprobar</span>` : ""}</div>
              ${hasWorkers(r.by) ? `<div class="by">Contado por: ${esc(byText(r.by))}</div>` : ""}</div>
            <div class="mini-actions"><button class="del" data-invdel="${esc(r.id)}" aria-label="Quitar">${ICON_DEL}</button></div>
          </div>
          <div class="inv-row-nums">
            <div class="field"><span class="cost-cap">${costCaption(r)}</span><div class="cost-val">${fmtMoney(r.cost)}</div></div>
            <label class="field"><span>Cantidad</span>
              <span class="qty-wrap">
                <input data-invqty="${esc(r.id)}" inputmode="decimal" value="${qtyInputValue(r.qty)}" />
                <button type="button" class="unit-btn" data-invunit="${esc(r.id)}" aria-label="Cambiar unidad">${UNIT_LABEL[rowUnit(r)]}</button>
              </span>
            </label>
            <div class="total" data-invtotal="${esc(r.id)}">${fmtMoney(round2(r.cost * r.qty))}</div>
          </div>
        </li>`).join("")
      : `<li class="empty card">Escanea o busca un producto para comenzar el inventario</li>`;
    $("invPdf").disabled = $("invClear").disabled = rows.length === 0;
  }

  // Edición directa de cantidades en la lista
  $("invList").addEventListener("input", async (e) => {
    const id = e.target.dataset.invqty;
    if (!id) return;
    const row = await Inventory.get(id);
    if (!row) return;
    const qty = parseQty(e.target.value);
    e.target.classList.toggle("invalid", !qty);
    row.qty = round3(qty);
    await Inventory.put(row);
    document.querySelector(`[data-invtotal="${CSS.escape(id)}"]`).textContent = fmtMoney(round2(row.cost * row.qty));
    renderSummary(await Inventory.all());
  });
  $("invList").addEventListener("click", async (e) => {
    const unitBtn = e.target.closest("[data-invunit]");
    if (unitBtn) {
      e.preventDefault();
      // Cambiar la unidad de la fila: U → Kg → Paquete (si el producto tiene) → U
      const row = await Inventory.get(unitBtn.dataset.invunit);
      if (!row) return;
      const p = await Products.get(row.barcode);
      const order = ["U", "Kg"].concat(hasPack(p) ? ["Paq"] : []);
      const next = order[(order.indexOf(rowUnit(row)) + 1) % order.length];
      if (next === rowUnit(row)) return;
      const newId = rowId(row.barcode, next);
      if (await Inventory.get(newId)) return toast(`Este producto ya tiene otra fila en ${UNIT_LABEL[next]}. Edita esa cantidad.`, "err");
      await Inventory.replace(row.id, { ...row, id: newId, unit: next, cost: p ? costFor(p, next) : row.cost, updatedAt: Date.now() });
      renderInventory(newId);
      return;
    }
    const b = e.target.closest("[data-invdel]");
    if (!b) return;
    const row = await Inventory.get(b.dataset.invdel);
    if (row && (await confirmDialog(`¿Quitar "${row.name}" (${fmtQty(row.qty, rowUnit(row))}) del inventario?`, "Quitar"))) {
      await Inventory.del(row.id);
      renderInventory();
    }
  });

  onCodeEntered($("iBarcode"), lookupForInventory);
  attachSearch($("iBarcode"), async (code) => {
    const p = await Products.get(code);
    if (p) { $("iBarcode").value = ""; showForInventory(p); }
  });
  $("scanInventory").addEventListener("click", () => openScanner((code) => { $("iBarcode").value = code; lookupForInventory(code); }));
  $("invQty").addEventListener("input", () => { $("invQty").classList.remove("invalid"); updateCurrentTotal(); });
  $("invQty").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addCurrentToInventory(); } });
  $("invAdd").addEventListener("click", addCurrentToInventory);

  $("invClear").addEventListener("click", async () => {
    if (!(await confirmDialog("¿Limpiar todo el inventario? Se borrarán todos los productos contados (los productos registrados no se borran).", "Limpiar todo"))) return;
    await Inventory.clear();
    invProduct = null;
    $("invCurrent").hidden = true;
    $("iBarcode").value = "";
    renderInventory();
    toast("Inventario limpio", "ok");
  });

  // ---------------------------------------------------------------------------
  // PDF
  // ---------------------------------------------------------------------------
  $("invPdf").addEventListener("click", async () => {
    if (!window.jspdf) return toast("El generador de PDF aún se está cargando", "err");
    const rows = (await Inventory.all()).sort((a, b) => a.name.localeCompare(b.name, "es") || rowUnit(a).localeCompare(rowUnit(b)));
    if (!rows.length) return toast("No hay productos en el inventario", "err");

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    if (rows.some((r) => hasWorkers(r.by))) doc.setFontSize(9);
    const now = new Date();
    const dateStr = now.toLocaleString("es-CO", { dateStyle: "long", timeStyle: "short" });
    const green = [100, 162, 131];
    const s = summarize(rows);
    const unitText = (r) => rowUnit(r);
    // Columna "Contado por" solo si algún trabajador contó productos
    const withBy = rows.some((r) => hasWorkers(r.by));
    const body = rows.map((r, i) => {
      const line = [i + 1, isNoCode(r.barcode) || isPendingId(r.barcode) ? "Sin código" : r.barcode, r.name + (r.pending ? " (por aprobar)" : ""),
        fmtMoney(r.cost), numQty.format(round3(r.qty)), unitText(r), fmtMoney(round2(r.cost * r.qty))];
      if (withBy) line.splice(6, 0, byText(r.by));
      return line;
    });

    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.setTextColor(47, 62, 55);
    doc.text("Inventario", 40, 50);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(122, 140, 131);
    doc.text(`Generado: ${dateStr}`, 40, 68);
    doc.text(`${rows.length} registros · ${s.units}`, 40, 82);

    doc.autoTable({
      startY: 98,
      head: [["#", "Código", "Producto", "Costo", "Cantidad", "Unidad"].concat(withBy ? ["Contado por"] : [], ["Total"])],
      body,
      foot: [[{ content: "TOTAL INVENTARIO", colSpan: withBy ? 7 : 6, styles: { halign: "right" } }, { content: fmtMoney(s.grand), styles: { halign: "right" } }]],
      theme: "grid",
      styles: { font: "helvetica", fontSize: 9, cellPadding: 5, lineColor: [225, 236, 230], textColor: [47, 62, 55] },
      headStyles: { fillColor: green, textColor: 255, fontStyle: "bold" },
      footStyles: { fillColor: [237, 246, 241], textColor: [47, 62, 55], fontStyle: "bold", fontSize: 10 },
      alternateRowStyles: { fillColor: [248, 252, 250] },
      columnStyles: {
        0: { halign: "center", cellWidth: 24 },
        1: { cellWidth: 82 },
        3: { halign: "right", cellWidth: 70 },
        4: { halign: "right", cellWidth: 52 },
        5: { halign: "center", cellWidth: 46 },
        ...(withBy ? { 6: { cellWidth: 90, fontSize: 8 }, 7: { halign: "right", cellWidth: 74 } } : { 6: { halign: "right", cellWidth: 80 } }),
      },
      showFoot: "lastPage",
      didDrawPage: () => {
        const h = doc.internal.pageSize.getHeight();
        doc.setFontSize(8);
        doc.setTextColor(150);
        doc.text(`Página ${doc.internal.getNumberOfPages()}`, doc.internal.pageSize.getWidth() - 40, h - 20, { align: "right" });
      },
    });

    const fileName = `inventario-${stamp(now)}.pdf`;
    await saveFile([doc.output("blob")], fileName, "application/pdf", "view");
    if (!isAndroidApp) toast("PDF descargado", "ok");
  });

  // ---------------------------------------------------------------------------
  // Datos: espacio usado
  // ---------------------------------------------------------------------------
  async function scanStorage() {
    let products = 0, withPhoto = 0, legacy = 0, photoSize = 0, dataSize = 0;
    await tx("products", "readonly", (s) => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const p = c.value;
        products++;
        if (p.photo) { withPhoto++; photoSize += photoBytes(p.photo); if (typeof p.photo === "string") legacy++; }
        dataSize += 120 + (p.name?.length || 0) * 2 + (p.barcode?.length || 0) * 2;
        c.continue();
      };
    });
    const invRows = await Inventory.count();
    dataSize += invRows * 160;
    return { products, withPhoto, legacy, photoSize, dataSize, invRows };
  }

  async function renderStorage() {
    const s = await scanStorage();
    let est = null;
    try { est = await navigator.storage?.estimate?.(); } catch { /* no disponible */ }
    const total = s.photoSize + s.dataSize;
    const avgPhoto = s.withPhoto ? s.photoSize / s.withPhoto : 50 * 1024;
    const rows = [
      ["Productos registrados", num.format(s.products)],
      ["Productos con foto", num.format(s.withPhoto)],
      ["Fotos", fmtBytes(s.photoSize)],
      ["Datos (textos y precios)", fmtBytes(s.dataSize)],
      ["En el inventario actual", `${num.format(s.invRows)} productos`],
      ["Total de la app", fmtBytes(total)],
    ];
    if (est?.quota) rows.push(["Espacio disponible para la app", fmtBytes(Math.max(0, est.quota - (est.usage || 0)))]);
    $("storageInfo").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
    const base = Math.max(total, 1);
    $("meterPhotos").style.width = `${(s.photoSize / base) * 100}%`;
    $("meterData").style.width = `${(s.dataSize / base) * 100}%`;
    $("storageHint").textContent = `Una foto ocupa en promedio ${fmtBytes(avgPhoto)}. Con 5.000 productos con foto serían unos ${fmtBytes(avgPhoto * 5000 + 5000 * 200)}.`;

    $("photoStatus").textContent = s.legacy
      ? `${num.format(s.legacy)} fotos anteriores todavía se pueden reducir.`
      : s.withPhoto ? "Todas las fotos están optimizadas." : "Aún no hay fotos guardadas.";
    $("optimizeBtn").hidden = !s.legacy || optimizing;
    renderBackupInfo(s.products);
  }

  // ---------------------------------------------------------------------------
  // Optimizar fotos antiguas (guardadas antes como texto a 900 px)
  // ---------------------------------------------------------------------------
  let optimizing = false;
  async function optimizePhotos(manual = false) {
    if (optimizing) return;
    optimizing = true;
    $("optimizeBtn").hidden = true;
    let done = 0, saved = 0;
    try {
      const keys = await Products.keys();
      for (const k of keys) {
        const p = await Products.get(k);
        if (!p || typeof p.photo !== "string") continue;
        try {
          const blob = await compressImage(p.photo);
          const before = photoBytes(p.photo);
          if (blob.size < before) {
            await Products.put({ ...p, photo: blob });
            saved += before - blob.size;
          } else {
            await Products.put({ ...p, photo: dataURLToBlob(p.photo) });
          }
          done++;
          if (currentView === "datos") $("photoStatus").textContent = `Optimizando fotos… ${num.format(done)}`;
        } catch (err) { console.warn("No se pudo optimizar", k, err); }
      }
    } finally {
      optimizing = false;
    }
    if (done && manual) toast(`Fotos optimizadas: se liberaron ${fmtBytes(saved)}`, "ok");
    if (currentView === "datos") renderStorage();
  }
  $("optimizeBtn").addEventListener("click", () => optimizePhotos(true));

  // ---------------------------------------------------------------------------
  // Copia de seguridad y restauración
  // Formato: un objeto JSON por línea (encabezado, productos, inventario)
  // ---------------------------------------------------------------------------
  const BACKUP_APP = "inventario-corpoautonoma";
  const LAST_BACKUP_KEY = "inventario:lastBackup";
  let busy = false;

  function setProgress(fraction, text) {
    $("backupProgress").hidden = fraction == null;
    $("backupProgress").firstElementChild.style.width = `${Math.round((fraction || 0) * 100)}%`;
    if (text != null) $("backupStatus").textContent = text;
  }

  function renderBackupInfo(productCount) {
    const last = Number(ls.get(LAST_BACKUP_KEY)) || 0;
    $("lastBackup").textContent = last
      ? `Última copia: ${new Date(last).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" })}`
      : "Aún no has creado ninguna copia en este celular.";
    const days = last ? (Date.now() - last) / 86400000 : Infinity;
    const alert = $("backupAlert");
    alert.hidden = !(productCount > 0 && days > 7);
    alert.textContent = last
      ? `Tu última copia tiene ${Math.floor(days)} días. Te recomendamos crear una nueva.`
      : "Te recomendamos crear una copia de seguridad para no perder tus productos.";
  }

  $("backupBtn").addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    $("backupBtn").disabled = $("restoreBtn").disabled = true;
    try {
      const keys = await Products.keys();
      const inv = await Inventory.all();
      const parts = [JSON.stringify({ type: "header", app: BACKUP_APP, version: 3, createdAt: new Date().toISOString(), products: keys.length, inventory: inv.length }) + "\n"];
      setProgress(0, "Preparando copia…");
      let i = 0;
      for (const k of keys) {
        const p = await Products.get(k);
        if (!p) continue;
        const photo = p.photo ? (typeof p.photo === "string" ? p.photo : await blobToDataURL(p.photo)) : null;
        parts.push(JSON.stringify({ type: "product", ...p, photo }) + "\n");
        i++;
        if (i % 25 === 0) setProgress((i / keys.length) * 0.5, `Preparando copia… ${num.format(i)} de ${num.format(keys.length)}`);
      }
      inv.forEach((r) => parts.push(JSON.stringify({ type: "inventory", ...r }) + "\n"));
      const fileName = `respaldo-inventario-${stamp()}.json`;
      setProgress(0.5, "Guardando archivo…");
      await saveFile(parts, fileName, "application/json", "share", (f) => setProgress(0.5 + f * 0.5));
      ls.set(LAST_BACKUP_KEY, String(Date.now()));
      setProgress(null, `Copia creada: ${fileName} (${num.format(keys.length)} productos).${isAndroidApp ? " Quedó en Descargas." : ""}`);
      toast("Copia de seguridad creada", "ok");
      renderBackupInfo(keys.length);
    } catch (err) {
      console.error(err);
      setProgress(null, "");
      toast("No se pudo crear la copia", "err");
    } finally {
      busy = false;
      $("backupBtn").disabled = $("restoreBtn").disabled = false;
    }
  });

  /** Lee un archivo línea por línea en bloques (no carga todo en memoria). */
  async function* readLines(file) {
    const CHUNK = 4 * 1024 * 1024;
    const decoder = new TextDecoder();
    let rest = "";
    for (let pos = 0; pos < file.size; pos += CHUNK) {
      const buf = await file.slice(pos, pos + CHUNK).arrayBuffer();
      rest += decoder.decode(buf, { stream: pos + CHUNK < file.size });
      const lines = rest.split("\n");
      rest = lines.pop();
      for (const l of lines) if (l.trim()) yield [l, Math.min(1, (pos + CHUNK) / file.size)];
    }
    if (rest.trim()) yield [rest, 1];
  }

  $("restoreBtn").addEventListener("click", () => { if (!busy) $("restoreFile").click(); });
  $("restoreFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    let header;
    try {
      const first = await file.slice(0, 4096).text();
      header = JSON.parse(first.split("\n")[0]);
    } catch { header = null; }
    if (!header || header.app !== BACKUP_APP || header.type !== "header") {
      return toast("Ese archivo no es una copia de seguridad de esta app", "err");
    }
    const when = new Date(header.createdAt).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" });
    const ok = await confirmDialog(
      `La copia es del ${when} y tiene ${num.format(header.products)} productos y ${num.format(header.inventory)} en inventario. ` +
      "Se agregarán a este celular; los que tengan el mismo código se reemplazarán por los de la copia. ¿Restaurar?",
      "Restaurar"
    );
    if (!ok) return;

    busy = true;
    $("backupBtn").disabled = $("restoreBtn").disabled = true;
    let nProducts = 0, nInv = 0, bad = 0;
    let batch = [];
    const flush = async () => { if (batch.length) { await Products.putMany(batch); batch = []; } };
    try {
      setProgress(0, "Restaurando…");
      for await (const [line, progress] of readLines(file)) {
        let rec;
        try { rec = JSON.parse(line); } catch { bad++; continue; }
        const { type, ...data } = rec;
        if (type === "product" && data.barcode) {
          if (typeof data.photo === "string" && data.photo.startsWith("data:")) {
            try { data.photo = dataURLToBlob(data.photo); } catch { data.photo = null; }
          } else data.photo = null;
          batch.push(data);
          nProducts++;
          if (batch.length >= 40) {
            await flush();
            setProgress(progress, `Restaurando… ${num.format(nProducts)} productos`);
          }
        } else if (type === "inventory" && data.barcode) {
          await flush();
          // Copias de versiones anteriores no traen "id": se calcula con código + unidad
          data.unit = rowUnit(data);
          data.id = rowId(data.barcode, data.unit);
          await Inventory.put(data);
          nInv++;
        }
      }
      await flush();
      invalidateIndex();
      photoUrls.forEach((v) => URL.revokeObjectURL(v.url));
      photoUrls.clear();
      setProgress(null, `Restauración completa: ${num.format(nProducts)} productos y ${num.format(nInv)} en inventario.${bad ? ` (${bad} líneas dañadas omitidas)` : ""}`);
      toast("Copia restaurada", "ok");
      renderStorage();
    } catch (err) {
      console.error(err);
      await flush().catch(() => {});
      invalidateIndex();
      setProgress(null, `La restauración se detuvo después de ${num.format(nProducts)} productos.`);
      toast("No se pudo terminar la restauración", "err");
    } finally {
      busy = false;
      $("backupBtn").disabled = $("restoreBtn").disabled = false;
    }
  });

  // ---------------------------------------------------------------------------
  // Importar / exportar productos con Excel
  // ---------------------------------------------------------------------------
  const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const FIELDS = [
    { key: "barcode", label: "Código de barras", type: "code" },
    { key: "name", label: "Nombre del producto", type: "text", req: true },
    { key: "unit", label: "Se vende por (U/Kg)", type: "unit" },
    { key: "cost", label: "Costo por unidad", type: "money" },
    { key: "price", label: "Valor de venta", type: "money" },
    { key: "wholesale", label: "Valor por mayor", type: "money" },
    { key: "packValue", label: "Valor por paquete/paca", type: "money" },
  ];
  const colLetter = (i) => { let s = ""; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  const cellText = (v) => (v == null ? "" : v instanceof Date ? v.toLocaleDateString("es-CO") : String(v).trim());
  const isEmpty = (v) => cellText(v) === "";

  /** Reconoce a qué campo corresponde el título de una columna. */
  function classifyHeader(text) {
    const n = norm(text).replace(/[^a-z0-9/ ]+/g, " ").replace(/\s+/g, " ").trim();
    if (!n) return null;
    const pack = /\b(paquete|paq|paca|pacas|caja|cajas|bulto|fardo|display|six|docena)\b/.test(n) || /\bpaquet/.test(n);
    const cost = /\b(costo|cost|compra)\b/.test(n);
    const sale = /\b(venta|vta|precio|pvp|valor|detal)\b/.test(n);
    if (/\b(codigo|cod|barras|ean|upc|sku|referencia|ref)\b/.test(n)) return "barcode";
    if (/se vende|unidad de medida|\bmedida\b|u\/kg|^unidad$|^um$|^und$/.test(n)) return "unit";
    if (/\bmayor|mayorista|al por mayor/.test(n)) return "wholesale";
    if (pack && (cost || sale || /\b(valor|por|x)\b/.test(n))) return "packValue";
    if (cost) return "cost";
    if (sale) return "price";
    if (/\b(nombre|producto|productos|descripcion|articulo|item)\b/.test(n)) return "name";
    return null;
  }

  /** Convierte "1.562", "$ 12.500", "2,5" o 1562 en número; texto como "oferta 3944" → null. */
  function parseNumberCell(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    let t = cellText(v).replace(/cop|\$|\s/gi, "");
    if (!t || !/^-?[\d.,]+$/.test(t)) return null;
    const lastDot = t.lastIndexOf("."), lastComma = t.lastIndexOf(",");
    if (lastDot >= 0 && lastComma >= 0) {
      t = lastComma > lastDot ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
    } else if (lastDot >= 0) {
      t = /^-?\d{1,3}(\.\d{3})+$/.test(t) ? t.replace(/\./g, "") : t;
    } else if (lastComma >= 0) {
      t = /^-?\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, "") : t.replace(",", ".");
    }
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  const looksNumeric = (v) => !isEmpty(v) && parseNumberCell(v) !== null;

  /** Elige la fila de títulos: la que más columnas reconoce y va seguida de datos. */
  function detectHeaderRow(rows) {
    let best = -1, bestScore = 0;
    const limit = Math.min(rows.length, 30);
    for (let i = 0; i < limit; i++) {
      const fields = new Set((rows[i] || []).map(classifyHeader).filter(Boolean));
      if (!fields.size) continue;
      let score = fields.size;
      // Bonificación si las siguientes filas con contenido parecen datos (texto + números)
      let seen = 0;
      for (let j = i + 1; j < rows.length && seen < 3; j++) {
        const r = rows[j] || [];
        if (r.every(isEmpty)) continue;
        seen++;
        if (r.some(looksNumeric) && r.some((v) => !isEmpty(v) && !looksNumeric(v))) { score += 2; break; }
        if (new Set(r.map(classifyHeader).filter(Boolean)).size >= 2) break; // otra fila de títulos
      }
      if (score >= bestScore) { best = i; bestScore = score; }
    }
    return best;
  }

  /** Propone qué columna corresponde a cada campo. */
  function autoMap(rows, headerRow) {
    const header = headerRow >= 0 ? rows[headerRow] || [] : [];
    const map = {};
    header.forEach((h, c) => {
      const f = classifyHeader(h);
      if (f && map[f] == null) map[f] = c;
    });
    if (map.name == null) {
      // Sin título de nombre: la columna con más textos (no números) en los datos
      const used = new Set(Object.values(map));
      const counts = {};
      rows.slice(headerRow + 1, headerRow + 201).forEach((r) => (r || []).forEach((v, c) => {
        if (!used.has(c) && !isEmpty(v) && !looksNumeric(v)) counts[c] = (counts[c] || 0) + 1;
      }));
      const bestCol = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      if (bestCol) map.name = Number(bestCol[0]);
    }
    return map;
  }

  /** Convierte las filas del archivo en productos según el mapeo de columnas. */
  function rowsToProducts(rows, headerRow, map) {
    const out = [];
    let skipped = 0, ignored = 0;
    for (let i = headerRow + 1; i < rows.length; i++) {
      const r = rows[i] || [];
      if (r.every(isEmpty)) continue;
      const name = map.name != null ? cellText(r[map.name]).replace(/\s+/g, " ") : "";
      // Omitir filas sin nombre, totales y títulos repetidos (fila con 2 o más títulos reconocidos)
      const repeatedHeader = new Set(r.map(classifyHeader).filter(Boolean)).size >= 2;
      if (!name || looksNumeric(name) || /^total(es)?\b/i.test(name) || repeatedHeader) { if (!repeatedHeader) skipped++; continue; }
      const p = { name, _row: i + 1 };
      for (const f of FIELDS) {
        if (f.key === "name" || map[f.key] == null) continue;
        const v = r[map[f.key]];
        if (isEmpty(v)) continue;
        if (f.type === "code") {
          p.barcode = typeof v === "number" ? String(Math.round(v)) : cellText(v).replace(/\.0+$/, "");
        } else if (f.type === "unit") {
          const u = norm(v);
          p.unit = /kg|kilo/.test(u) ? "Kg" : /^(u|un|und|unid|unidad|unidades)\b/.test(u) ? "U" : undefined;
        } else {
          const n = parseNumberCell(v);
          if (n === null || n < 0) { ignored++; continue; }
          p[f.key] = f.type === "int" ? Math.round(n) || undefined : round2(n);
        }
      }
      out.push(p);
    }
    return { products: out, skipped, ignored };
  }

  /** Lee el archivo (xlsx o csv) y devuelve sus hojas como listas de filas. */
  async function readSpreadsheet(file) {
    const name = (file.name || "").toLowerCase();
    if (name.endsWith(".csv") || name.endsWith(".txt") || file.type === "text/csv") {
      const text = await file.text();
      const first = text.split(/\r?\n/)[0] || "";
      const delim = [";", ",", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
      const rows = [];
      let row = [], cell = "", q = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) {
          if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
          else if (ch === '"') q = false;
          else cell += ch;
        } else if (ch === '"') q = true;
        else if (ch === delim) { row.push(cell); cell = ""; }
        else if (ch === "\n" || ch === "\r") {
          if (ch === "\r" && text[i + 1] === "\n") i++;
          row.push(cell); rows.push(row); row = []; cell = "";
        } else cell += ch;
      }
      if (cell || row.length) { row.push(cell); rows.push(row); }
      return [{ sheet: file.name, data: rows }];
    }
    if (name.endsWith(".xls")) throw new Error("xls");
    if (!window.readXlsxFile) throw new Error("lib");
    return await window.readXlsxFile(file);
  }

  let importState = null;

  function renderImportPreview() {
    const st = importState;
    const box = $("importPreview");
    if (!st) { box.hidden = true; box.innerHTML = ""; return; }
    const rows = st.sheets[st.sheetIndex].data;
    const { products, skipped, ignored } = rowsToProducts(rows, st.headerRow, st.map);
    st.products = products;
    const index = st.index;
    const byCode = new Map(index.map((p) => [p.barcode, p]));
    const byName = new Map(index.map((p) => [p.n, p]));
    let created = 0, updated = 0;
    products.forEach((p) => ((p.barcode && byCode.has(p.barcode)) || byName.has(norm(p.name)) ? updated++ : created++));
    const noCost = products.filter((p) => p.cost == null && p.packValue == null).length;
    const noCode = products.filter((p) => !p.barcode).length;

    const maxCols = Math.max(0, ...rows.slice(0, 300).map((r) => (r || []).length));
    const header = st.headerRow >= 0 ? rows[st.headerRow] || [] : [];
    const sample = (c) => { for (let i = st.headerRow + 1; i < Math.min(rows.length, st.headerRow + 40); i++) { const v = (rows[i] || [])[c]; if (!isEmpty(v)) return cellText(v).slice(0, 18); } return ""; };
    const colOptions = Array.from({ length: maxCols }, (_, c) => {
      const h = cellText(header[c]);
      return `<option value="${c}">${colLetter(c)} · ${esc(h || "(sin título)")}${h ? "" : ` – ej: ${esc(sample(c))}`}</option>`;
    }).join("");
    const headerOptions = [`<option value="-1">El archivo no tiene títulos</option>`].concat(
      rows.slice(0, 30).map((r, i) => {
        const txt = (r || []).filter((v) => !isEmpty(v)).map(cellText).slice(0, 4).join(", ");
        return txt ? `<option value="${i}">Fila ${i + 1}: ${esc(txt.slice(0, 45))}</option>` : "";
      })).join("");

    box.hidden = false;
    box.innerHTML = `<div class="import-box">
      <h3>${esc(st.fileName)}</h3>
      ${st.sheets.length > 1 ? `<label class="field"><span>Hoja</span><select id="impSheet">${st.sheets.map((s, i) => `<option value="${i}">${esc(s.sheet)} (${num.format(s.data.length)} filas)</option>`).join("")}</select></label>` : ""}
      <label class="field"><span>Fila de títulos</span><select id="impHeader">${headerOptions}</select></label>
      <p class="hint">Revisa qué columna del archivo corresponde a cada dato. Las marcadas en verde se detectaron solas.</p>
      <div class="map-grid">
        ${FIELDS.map((f) => `<label for="map_${f.key}" class="${f.req ? "req" : ""}">${f.label}</label>
          <select id="map_${f.key}" data-field="${f.key}" class="${st.map[f.key] != null ? "found" : ""}">
            <option value="">— No está en el archivo —</option>${colOptions}
          </select>`).join("")}
      </div>
      <div class="stats">
        <span>${num.format(products.length)} productos</span>
        <span>${num.format(created)} nuevos</span>
        <span>${num.format(updated)} se actualizan</span>
        ${noCode ? `<span class="warn">${num.format(noCode)} sin código de barras</span>` : ""}
        ${noCost ? `<span class="warn">${num.format(noCost)} sin costo</span>` : ""}
        ${ignored ? `<span class="warn">${num.format(ignored)} valores con texto ignorados</span>` : ""}
        ${skipped ? `<span class="warn">${num.format(skipped)} filas sin nombre omitidas</span>` : ""}
      </div>
      ${products.length ? `<div class="table-wrap"><table class="preview">
        <tr><th>Producto</th><th>Costo</th><th>Venta</th><th>Mayor</th><th>Paquete</th></tr>
        ${products.slice(0, 8).map((p) => `<tr>
          <td>${esc(p.name)}${p.barcode ? `<br><span class="muted">${esc(p.barcode)}</span>` : ""}</td>
          <td>${p.cost != null ? fmtMoney(p.cost) : "—"}</td>
          <td>${p.price != null ? fmtMoney(p.price) : "—"}</td>
          <td>${p.wholesale != null ? fmtMoney(p.wholesale) : "—"}</td>
          <td>${p.packValue != null ? fmtMoney(p.packValue) : "—"}</td>
        </tr>`).join("")}
      </table></div>${products.length > 8 ? `<p class="hint center">… y ${num.format(products.length - 8)} más</p>` : ""}` : `<p class="hint">No se encontraron productos. Revisa la columna del nombre y la fila de títulos.</p>`}
      <p class="hint">Los productos que ya existen (mismo código o mismo nombre) se actualizan solo con los valores que trae el archivo; su foto se conserva.</p>
      <div class="actions">
        <button class="btn ghost" id="impCancel">Cancelar</button>
        <button class="btn primary" id="impGo" ${products.length ? "" : "disabled"}>Importar ${num.format(products.length)}</button>
      </div>
    </div>`;
    if ($("impSheet")) $("impSheet").value = String(st.sheetIndex);
    $("impHeader").value = String(st.headerRow);
    FIELDS.forEach((f) => { $(`map_${f.key}`).value = st.map[f.key] != null ? String(st.map[f.key]) : ""; });
  }

  $("importPreview").addEventListener("change", (e) => {
    const st = importState;
    if (!st) return;
    if (e.target.id === "impSheet") {
      st.sheetIndex = Number(e.target.value);
      st.headerRow = detectHeaderRow(st.sheets[st.sheetIndex].data);
      st.map = autoMap(st.sheets[st.sheetIndex].data, st.headerRow);
    } else if (e.target.id === "impHeader") {
      st.headerRow = Number(e.target.value);
      st.map = autoMap(st.sheets[st.sheetIndex].data, st.headerRow);
    } else if (e.target.dataset.field) {
      const f = e.target.dataset.field;
      if (e.target.value === "") delete st.map[f];
      else st.map[f] = Number(e.target.value);
    }
    renderImportPreview();
  });
  $("importPreview").addEventListener("click", (e) => {
    if (e.target.id === "impCancel") { importState = null; renderImportPreview(); $("importStatus").textContent = ""; }
    if (e.target.id === "impGo") runImport();
  });

  $("importBtn").addEventListener("click", () => { if (!busy) $("importFile").click(); });
  $("importFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    $("importStatus").textContent = "Leyendo archivo…";
    let sheets;
    try {
      sheets = (await readSpreadsheet(file)).filter((s) => s.data && s.data.length);
    } catch (err) {
      console.error(err);
      $("importStatus").textContent = "";
      return toast(err.message === "xls"
        ? "Ese archivo es de Excel antiguo (.xls). Ábrelo en Excel y guárdalo como .xlsx"
        : "No se pudo leer el archivo. Usa un archivo de Excel (.xlsx) o CSV", "err");
    }
    if (!sheets.length) { $("importStatus").textContent = ""; return toast("El archivo está vacío", "err"); }
    // Hoja por defecto: la llamada "Productos" o la que tenga más filas
    let sheetIndex = sheets.findIndex((s) => /product/i.test(s.sheet));
    if (sheetIndex < 0) sheetIndex = sheets.reduce((best, s, i) => (s.data.length > sheets[best].data.length ? i : best), 0);
    const headerRow = detectHeaderRow(sheets[sheetIndex].data);
    importState = { fileName: file.name, sheets, sheetIndex, headerRow, map: autoMap(sheets[sheetIndex].data, headerRow), index: await getIndex() };
    $("importStatus").textContent = "";
    renderImportPreview();
    $("importPreview").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  async function runImport() {
    const st = importState;
    if (!st || busy || !st.products?.length) return;
    if (st.map.name == null) return toast("Elige la columna del nombre del producto", "err");
    busy = true;
    $("impGo").disabled = true;
    const setP = (f, text) => {
      $("importProgress").hidden = f == null;
      $("importProgress").firstElementChild.style.width = `${Math.round((f || 0) * 100)}%`;
      if (text != null) $("importStatus").textContent = text;
    };
    let created = 0, updated = 0;
    try {
      const all = await Products.all();
      const byCode = new Map(all.map((p) => [p.barcode, p]));
      const byName = new Map(all.map((p) => [norm(p.name), p]));
      let next = 0;
      all.forEach((p) => { const m = /^SC-(\d+)$/.exec(p.barcode); if (m) next = Math.max(next, Number(m[1])); });
      const batch = [];
      const renames = [];
      const now = Date.now();
      st.products.forEach((row) => {
        const { _row, ...data } = row;
        const fields = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== ""));
        let existing = fields.barcode ? byCode.get(fields.barcode) : null;
        let oldKey = null;
        if (!existing) {
          const sameName = byName.get(norm(fields.name));
          // Mismo nombre: actualizarlo (si tenía código interno y ahora trae código real, se cambia)
          if (sameName && (!fields.barcode || isNoCode(sameName.barcode))) {
            existing = sameName;
            if (fields.barcode && fields.barcode !== sameName.barcode) oldKey = sameName.barcode;
          }
        }
        let product;
        if (existing) {
          product = { ...existing, ...fields, barcode: fields.barcode || existing.barcode, updatedAt: now };
          updated++;
        } else {
          product = { cost: 0, price: 0, unit: "U", photo: null, createdAt: now, ...fields, updatedAt: now };
          if (!product.barcode) product.barcode = `SC-${String(++next).padStart(4, "0")}`;
          created++;
        }
        if (oldKey) { renames.push([oldKey, product]); byCode.delete(oldKey); }
        else batch.push(product);
        byCode.set(product.barcode, product);
        byName.set(norm(product.name), product);
      });
      // Evitar escribir dos veces el mismo código (filas repetidas en el archivo: gana la última)
      const unique = [...new Map(batch.map((p) => [p.barcode, p])).values()];
      for (let i = 0; i < unique.length; i += 100) {
        await Products.putMany(unique.slice(i, i + 100));
        setP(Math.min(1, (i + 100) / unique.length), `Importando… ${num.format(Math.min(i + 100, unique.length))} de ${num.format(unique.length)}`);
      }
      for (const [oldKey, p] of renames) {
        await Products.replace(oldKey, p);
        await syncInventory(oldKey, p);
      }
      // Actualizar costos del inventario en curso de los productos importados
      const inv = await Inventory.all();
      for (const r of inv) {
        const p = byCode.get(r.barcode);
        if (p && (st.map.cost != null || st.map.packValue != null)) {
          const c = costFor(p, rowUnit(r));
          if (c && c !== r.cost) await Inventory.put({ ...r, cost: c, name: p.name });
        }
      }
      invalidateIndex();
      importState = null;
      renderImportPreview();
      setP(null, `Importación completa: ${num.format(created)} nuevos y ${num.format(updated)} actualizados.`);
      toast("Productos importados", "ok");
      renderStorage();
    } catch (err) {
      console.error(err);
      invalidateIndex();
      setP(null, "La importación no se pudo completar.");
      toast("Error al importar", "err");
    } finally {
      busy = false;
    }
  }

  // ----- Plantilla y exportación
  const HEADER_STYLE = { fontWeight: "bold", color: "#FFFFFF", backgroundColor: "#64A283", alignVertical: "center", height: 26 };
  const MONEY_FMT = "#,##0";
  const productColumns = [{ width: 18 }, { width: 34 }, { width: 12 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 18 }];

  async function writeXlsx(sheets, fileName) {
    if (!window.writeXlsxFile) return toast("El generador de Excel aún se está cargando", "err");
    const blob = await window.writeXlsxFile(sheets, { fontFamily: "Calibri", fontSize: 11 }).toBlob();
    await saveFile([blob], fileName, XLSX_MIME, "view");
    if (!isAndroidApp) toast("Archivo de Excel descargado", "ok");
  }

  $("templateBtn").addEventListener("click", () => {
    const head = FIELDS.map((f) => ({ value: f.label, ...HEADER_STYLE }));
    const ex = (code, name, unit, cost, price, mayor, pack) => [
      { value: code, type: String }, name, unit,
      ...[cost, price, mayor, pack].map((v) => (v == null ? null : { value: v, type: Number, format: MONEY_FMT })),
    ];
    const help = [
      [{ value: "Cómo llenar la plantilla", fontWeight: "bold", fontSize: 14 }],
      [],
      [{ value: "Columna", ...HEADER_STYLE }, { value: "Qué escribir", ...HEADER_STYLE }, { value: "¿Obligatoria?", ...HEADER_STYLE }],
      ["Código de barras", "El número del código de barras. Si el producto no tiene, déjala vacía: la app le asigna un código interno y lo encuentras por el nombre.", "No"],
      ["Nombre del producto", "El nombre como lo quieres ver en la app.", "Sí"],
      ["Se vende por (U/Kg)", "Escribe U si se vende por unidad o Kg si se vende por kilo. Si la dejas vacía se toma U.", "No"],
      ["Costo por unidad", "Lo que te cuesta una unidad (o un kilo). Solo números, sin $ ni puntos si puedes.", "No"],
      ["Valor de venta", "Precio de venta al detal.", "No"],
      ["Valor por mayor", "Precio cuando otro negocio compra en grandes cantidades.", "No"],
      ["Valor por paquete/paca", "Valor del paquete o paca completo (ej: paca de 24 aguas). Se usa cuando en el inventario cuentas por paquetes.", "No"],
      [],
      [{ value: "Ejemplos (escribe tus productos en la hoja «Productos»)", fontWeight: "bold" }],
      FIELDS.map((f) => ({ value: f.label, fontWeight: "bold", backgroundColor: "#EDF6F1" })),
      ex("7702001000001", "Agua cristal 600 ml", "U", 900, 1500, 1200, 20000),
      ex("", "Tomate chonto", "Kg", 3000, 4200, 3800, null),
      ex("7702002000002", "Jabón en barra x3", "U", 1800, 2600, 2300, 5100),
      [],
      ["Consejos: no combines celdas, usa una fila por producto y deja la primera fila con los títulos. Puedes cambiar el orden de las columnas: la app las reconoce por el título."],
    ];
    writeXlsx([
      { sheet: "Productos", data: [head], columns: productColumns, stickyRowsCount: 1 },
      { sheet: "Instrucciones", data: help, columns: [{ width: 24 }, { width: 70 }, { width: 14 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 18 }] },
    ], "plantilla-productos.xlsx");
  });

  $("exportXlsBtn").addEventListener("click", async () => {
    const all = (await Products.all()).sort((a, b) => a.name.localeCompare(b.name, "es"));
    if (!all.length) return toast("Aún no hay productos para exportar", "err");
    const money = (v) => (v || v === 0 ? { value: v, type: Number, format: MONEY_FMT } : null);
    const data = [FIELDS.map((f) => ({ value: f.label, ...HEADER_STYLE }))].concat(all.map((p) => [
      { value: p.barcode, type: String }, p.name, unitOf(p), money(p.cost), money(p.price), money(p.wholesale), money(p.packValue),
    ]));
    writeXlsx([{ sheet: "Productos", data, columns: productColumns, stickyRowsCount: 1 }], `productos-${stamp()}.xlsx`);
  });

  // ---------------------------------------------------------------------------
  // Trabajadores: celulares vinculados por WiFi que consultan y cuentan
  // ---------------------------------------------------------------------------
  const ago = (t) => {
    if (!t) return "nunca";
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return "hace un momento";
    if (m < 60) return `hace ${m} min`;
    const h = Math.round(m / 60);
    if (h < 24) return `hace ${h} h`;
    return new Date(t).toLocaleDateString("es-CO", { day: "numeric", month: "short" });
  };
  const n0 = (v) => (v == null || v === "" || isNaN(Number(v)) ? null : Number(v));

  function syncState() {
    try { return JSON.parse(Sync.syncStatus()); } catch { return null; }
  }

  function renderWorkers() {
    if (!Sync) return;
    const st = syncState();
    if (!st) return;
    syncEnabled = !!st.enabled;
    $("workersCard").hidden = false;
    const box = $("syncStatusBox");
    const online = (st.devices || []).filter((d) => d.online).length;
    if (!st.enabled) {
      box.className = "sync-status off";
      box.innerHTML = `<div><span class="dot"></span><strong>Apagada</strong></div><span>Actívala cuando tus trabajadores vayan a consultar o a hacer inventario.</span>`;
    } else if (!st.ip) {
      box.className = "sync-status off";
      box.innerHTML = `<div><span class="dot"></span><strong>Sin WiFi</strong></div><span>Conecta este celular al WiFi del negocio.</span>`;
    } else {
      box.className = "sync-status";
      box.innerHTML = `<div><span class="dot on"></span><strong>Activa</strong> · ${online === 1 ? "1 trabajador conectado" : `${online} trabajadores conectados`}</div>
        <span class="muted">Funciona aunque cierres la app, mientras este celular esté encendido y en el WiFi. Gasta algo más de batería: apágala cuando no la uses.</span>`;
    }
    $("syncToggle").textContent = st.enabled ? "Apagar conexión con trabajadores" : "Activar conexión con trabajadores";
    $("syncToggle").className = `btn block ${st.enabled ? "danger-soft" : "primary"}`;
    $("pairBtn").hidden = !st.enabled;
    $("batteryAlert").hidden = !st.enabled || st.batteryOk !== false;
    const devs = (st.devices || []).sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
    $("devTitle").hidden = devs.length === 0;
    $("deviceList").innerHTML = devs.map((d) => `<li>
        <div><div class="name"><span class="dot ${d.online ? "on" : ""}"></span>${esc(d.name)}</div>
          <div class="muted">${d.online ? "Conectado ahora" : `Visto ${ago(d.lastSeen)}`}</div></div>
        <div class="controls">
          <select class="role" data-role="${esc(d.id)}" aria-label="Permiso de ${esc(d.name)}">
            <option value="counter" ${d.role !== "editor" ? "selected" : ""}>Contador</option>
            <option value="editor" ${d.role === "editor" ? "selected" : ""}>Editor</option>
          </select>
          <button class="icon-btn ghost" data-unpair="${esc(d.id)}" aria-label="Desvincular ${esc(d.name)}">${ICON_DEL}</button>
        </div>
      </li>`).join("");
  }

  async function initSync() {
    if (!Sync) return;
    const st = syncState();
    syncEnabled = !!st?.enabled;
    if (syncEnabled) await pushCatalog();
    await processSyncEvents();
    // Revisar cada pocos segundos por si no llegó el aviso (app en segundo plano, etc.)
    setInterval(() => {
      if (document.hidden) return;
      processSyncEvents();
      if (currentView === "datos") renderWorkers();
    }, 3000);
  }
  window.__syncChanged = () => {
    processSyncEvents();
    if (currentView === "datos") renderWorkers();
  };

  if (Sync) {
    $("syncToggle").addEventListener("click", async () => {
      const st = syncState();
      if (st?.enabled) {
        const ok = await confirmDialog("¿Apagar la conexión? Los trabajadores no podrán consultar precios actualizados ni enviar conteos hasta que la vuelvas a activar. Lo que cuenten mientras tanto se enviará después.", "Apagar");
        if (!ok) return;
        Sync.syncSetEnabled(false);
        syncEnabled = false;
      } else {
        Sync.syncSetEnabled(true);
        syncEnabled = true;
        await pushCatalog();
      }
      setTimeout(renderWorkers, 300);
      renderWorkers();
    });
    $("batteryBtn").addEventListener("click", () => Sync.syncAskBattery());
    $("pairBtn").addEventListener("click", showPairQr);
    $("qrClose").addEventListener("click", () => ($("qrSheet").hidden = true));
    $("qrNewKey").addEventListener("click", async () => {
      const ok = await confirmDialog("¿Cambiar el código QR? El código actual dejará de servir para vincular celulares nuevos. Los celulares ya vinculados siguen funcionando.", "Cambiar código");
      if (!ok) return;
      Sync.syncNewKey();
      showPairQr();
      toast("Código QR cambiado", "ok");
    });
    $("deviceList").addEventListener("change", (e) => {
      const id = e.target.dataset.role;
      if (!id) return;
      Sync.syncSetRole(id, e.target.value);
      toast(e.target.value === "editor" ? "Ahora puede consultar, contar y cambiar precios" : "Ahora puede consultar y contar", "ok");
    });
    $("deviceList").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-unpair]");
      if (!b) return;
      const d = (syncState()?.devices || []).find((x) => x.id === b.dataset.unpair);
      if (!d) return;
      const ok = await confirmDialog(`¿Desvincular el celular de ${d.name}? Ya no podrá consultar ni enviar conteos. Para volver a usarlo tendrá que escanear el código QR otra vez.`, "Desvincular");
      if (!ok) return;
      Sync.syncRemoveDevice(d.id);
      renderWorkers();
    });
  }

  function showPairQr() {
    const st = syncState();
    if (!st) return;
    if (!st.ip) return toast("Conecta este celular al WiFi del negocio", "err");
    const data = JSON.stringify({ inv: 1, h: st.ip, p: st.port, k: st.key, s: st.sid });
    if (window.qrcode) {
      const qr = window.qrcode(0, "M");
      qr.addData(data);
      qr.make();
      $("qrBox").innerHTML = qr.createSvgTag(6, 2);
    } else {
      $("qrBox").textContent = "No se pudo crear el código QR";
    }
    $("qrInfo").textContent = `Este celular: ${st.ip}`;
    $("qrSheet").hidden = false;
  }

  // ----- Aplicar lo que envían los trabajadores
  let processing = false;
  async function processSyncEvents() {
    if (!Sync || processing) return;
    processing = true;
    try {
      let events = [];
      try { events = JSON.parse(Sync.syncTakeEvents() || "[]"); } catch { events = []; }
      if (!events.length) return;
      const done = [];
      let counts = 0, news = 0, edits = 0, flashId = null, lastCount = null;
      const edited = new Set();
      for (const ev of events) {
        try {
          if (ev.type === "product") { if (await applyPendingEvent(ev)) news++; }
          else if (ev.type === "count") { flashId = await applyCountEvent(ev); counts++; lastCount = ev; }
          else if (ev.type === "edit") { if (await applyEditEvent(ev)) { edits++; edited.add(ev.barcode); } }
        } catch (err) { console.error(err); }
        done.push(ev.id);
      }
      Sync.syncAck(JSON.stringify(done));
      if (news || edits) invalidateIndex();
      if (news) schedulePush();
      renderPending();
      if (currentView === "inventario") renderInventory(flashId);
      const shown = $("queryResult").dataset.code;
      if (shown && edited.has(shown)) { const p = await Products.get(shown); if (p) showProduct(p); }
      if (currentView === "consultar" && edits) renderProductList();
      const msgs = [];
      if (counts === 1 && lastCount) msgs.push(`${lastCount.by}: ${lastCount.name || "producto"} ${fmtQty(Number(lastCount.qty), lastCount.unit)}`);
      else if (counts > 1) msgs.push(`${counts} conteos de trabajadores`);
      if (news) msgs.push(news === 1 ? "1 producto nuevo por aprobar" : `${news} productos nuevos por aprobar`);
      if (edits) msgs.push(edits === 1 ? "1 precio actualizado" : `${edits} precios actualizados`);
      if (msgs.length) toast(msgs.join(" · "), "ok");
    } finally {
      processing = false;
    }
  }

  async function applyPendingEvent(ev) {
    if (ev.barcode && (await Products.get(ev.barcode))) return false;
    if (await Pending.get(ev.pid)) return false;
    await Pending.put({
      id: ev.pid, barcode: cleanCode(ev.barcode), name: String(ev.name || "").trim(), unit: ev.unit === "Kg" ? "Kg" : "U",
      cost: n0(ev.cost) || 0, price: n0(ev.price) || 0, wholesale: n0(ev.wholesale), packValue: n0(ev.packValue),
      by: ev.by, at: ev.at || Date.now(),
    });
    return true;
  }

  /** Suma un conteo del trabajador al inventario (y anota quién lo contó). Devuelve el id de la fila. */
  async function applyCountEvent(ev) {
    const code = cleanCode(ev.code);
    const qty = Number(ev.qty) || 0;
    const unit = ["U", "Kg", "Paq"].includes(ev.unit) ? ev.unit : "U";
    const p = await Products.get(code);
    let pend = null;
    if (!p) pend = (await Pending.get(code)) || (await Pending.all()).find((x) => x.barcode && x.barcode === code) || null;
    const src = p || pend;
    const barcode = p ? p.barcode : pend ? pend.id : code;
    const id = rowId(barcode, unit);
    const existing = await Inventory.get(id);
    const by = { ...(existing?.by || {}) };
    const who = ev.by || "Trabajador";
    by[who] = round3((by[who] || 0) + qty);
    const row = {
      ...(existing || { id, barcode, addedAt: Date.now() }),
      name: src?.name || ev.name || existing?.name || code,
      cost: src ? costFor(src, unit) : existing?.cost || 0,
      unit, qty: round3((existing?.qty || 0) + qty), by, pending: !p, updatedAt: Date.now(),
    };
    await Inventory.put(row);
    return id;
  }

  async function applyEditEvent(ev) {
    const p = await Products.get(ev.barcode);
    if (!p) return false;
    const f = ev.fields || {};
    if ("cost" in f && n0(f.cost) != null) p.cost = n0(f.cost);
    if ("price" in f && n0(f.price) != null) p.price = n0(f.price);
    if ("wholesale" in f) p.wholesale = n0(f.wholesale) || null;
    if ("packValue" in f) p.packValue = n0(f.packValue) || null;
    p.updatedAt = Date.now();
    p.editedBy = ev.by;
    await Products.put(p);
    await syncInventory(p.barcode, p);
    return true;
  }

  // ----- Productos nuevos por aprobar
  async function renderPending() {
    const list = (await Pending.all()).sort((a, b) => (a.at || 0) - (b.at || 0));
    $("pendingCard").hidden = list.length === 0;
    $("pendingCount").textContent = list.length;
    $("tabBadge").hidden = list.length === 0;
    $("tabBadge").textContent = list.length;
    $("pendingList").innerHTML = list.map((x) => `<li>
        <div><div class="name">${esc(x.name)}</div>
          <div class="muted">${x.barcode ? esc(x.barcode) : "Sin código"} · registrado por ${esc(x.by || "trabajador")}</div>
          <div class="muted">Costo ${fmtMoney(x.cost)} · Venta ${fmtMoney(x.price)}${x.unit === "Kg" ? " (por Kg)" : ""}${x.wholesale ? ` · Mayor ${fmtMoney(x.wholesale)}` : ""}${x.packValue ? ` · Paquete ${fmtMoney(x.packValue)}` : ""}</div></div>
        <div class="btns">
          <button class="btn primary" data-approve="${esc(x.id)}">Aprobar</button>
          <button class="btn ghost" data-fix="${esc(x.id)}">Revisar</button>
          <button class="btn danger-soft" data-reject="${esc(x.id)}">Rechazar</button>
        </div>
      </li>`).join("");
  }

  /** Pasa las filas del inventario del producto pendiente al producto ya aprobado. */
  async function finalizePending(pend, product) {
    const rows = (await Inventory.all()).filter((r) => r.barcode === pend.id);
    for (const r of rows) {
      const unit = rowUnit(r);
      const nid = rowId(product.barcode, unit);
      const ex = await Inventory.get(nid);
      const by = { ...(ex?.by || {}) };
      Object.entries(r.by || {}).forEach(([k, q]) => (by[k] = round3((by[k] || 0) + q)));
      const merged = { ...(ex || r), id: nid, barcode: product.barcode, name: product.name, unit,
        qty: round3((ex?.qty || 0) + r.qty), by, pending: false, cost: costFor(product, unit) || r.cost, updatedAt: Date.now() };
      await Inventory.del(r.id);
      await Inventory.put(merged);
    }
    await Pending.del(pend.id);
  }

  async function approvePending(id) {
    const pend = await Pending.get(id);
    if (!pend) return;
    let product = pend.barcode ? await Products.get(pend.barcode) : null;
    if (!product) {
      product = {
        barcode: pend.barcode || (await nextNoCode()), name: pend.name, unit: pend.unit || "U",
        cost: pend.cost || 0, price: pend.price || 0, wholesale: pend.wholesale || null, packValue: pend.packValue || null,
        photo: null, createdAt: Date.now(), updatedAt: Date.now(), addedBy: pend.by,
      };
      await Products.put(product);
    }
    await finalizePending(pend, product);
    invalidateIndex();
    toast(`"${product.name}" aprobado`, "ok");
    renderPending();
    renderInventory();
  }

  $("pendingList").addEventListener("click", async (e) => {
    const a = e.target.closest("[data-approve]");
    if (a) return approvePending(a.dataset.approve);
    const f = e.target.closest("[data-fix]");
    if (f) {
      const pend = await Pending.get(f.dataset.fix);
      if (!pend) return;
      resetForm();
      approvingPending = pend;
      $("fBarcode").value = pend.barcode || "";
      $("fName").value = pend.name;
      setRadio("fUnit", pend.unit === "Kg" ? "Kg" : "U");
      setMoneyInput($("fCost"), pend.cost);
      setMoneyInput($("fPrice"), pend.price);
      setMoneyInput($("fWholesale"), pend.wholesale || null);
      setMoneyInput($("fPackValue"), pend.packValue || null);
      updateUnitLabels();
      $("editBannerText").textContent = `Producto nuevo de ${pend.by || "un trabajador"}: corrígelo si hace falta y guárdalo para aprobarlo`;
      $("editBanner").hidden = false;
      $("saveBtn").textContent = "Aprobar y guardar";
      showView("registrar");
      return;
    }
    const r = e.target.closest("[data-reject]");
    if (r) {
      const pend = await Pending.get(r.dataset.reject);
      if (!pend) return;
      const rows = (await Inventory.all()).filter((x) => x.barcode === pend.id);
      const ok = await confirmDialog(`¿Rechazar "${pend.name}"?${rows.length ? " También se quitará del inventario lo que contaron de este producto." : ""}`, "Rechazar");
      if (!ok) return;
      for (const x of rows) await Inventory.del(x.id);
      await Pending.del(pend.id);
      schedulePush();
      renderPending();
      renderInventory();
      toast("Producto rechazado", "ok");
    }
  });


  // ---------------------------------------------------------------------------
  // Inicio
  // ---------------------------------------------------------------------------
  // Botón "atrás" de Android: cierra ventanas abiertas o vuelve a la primera pestaña
  window.__back = () => {
    if (suggestBox) { closeSuggest(); return true; }
    if (!$("scanner").hidden) { closeScanner(); return true; }
    if (!$("confirm").hidden) { $("confirmNo").click(); return true; }
    if (!$("photoView").hidden) { $("photoView").hidden = true; return true; }
    if (!$("qrSheet").hidden) { $("qrSheet").hidden = true; return true; }
    if (importState) { importState = null; renderImportPreview(); return true; }
    if (currentView !== "registrar") { showView("registrar"); return true; }
    return false;
  };
  window.__toast = toast;

  updateUnitLabels();
  updateInvUnitUI();
  renderInventory();
  renderPending();
  initSync();
  // Optimizar en segundo plano las fotos guardadas con la versión anterior
  setTimeout(() => optimizePhotos(false), 2000);
  if (!isAndroidApp && "serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
