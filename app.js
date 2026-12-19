"use strict";
/* Cotton Leaf Check - user interface and flows.
   Photo result: server (best accuracy, gives place + temperature) -> falls back to the phone itself when offline.
   Live camera: runs the model inside the browser (ONNX); falls back to the server if that is not possible.
   Static mode (window.COTTON_STATIC, set by make_static_site.py): there is no server at all. Everything runs in the
   browser: the model, the photo checks, and the place + temperature lookup (geo.js). */
(() => {
  const STATIC = !!window.COTTON_STATIC;
  const D = window.Detect;
  const { STR, CLASS_NAMES, SPOKEN_NAMES } = window.I18N;
  const $ = (id) => document.getElementById(id);

  // The in-browser engine (ONNX Runtime Web) comes from our own server when `python download_ort.py` was run
  // (static/vendor/), otherwise from the CDN. window.COTTON_ORT_BASE can force a location (used by tests).
  const ORT_CDN = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
  const OFFLINE_CACHE = "cotton-offline-v1";
  let ortBasePromise = null;
  const abs = (u) => new URL(u, location.href).href;      // relative paths keep working under any folder / host
  const LOCAL_ORT = abs("static/vendor/");
  async function probeLocalOrt() {   // our own copy is used only if the files exist and are served as JavaScript
    const isJs = (r) => r.ok && /javascript|ecmascript/i.test(r.headers.get("content-type") || "");
    const a = await fetch(LOCAL_ORT + "ort.wasm.min.js", { method: "HEAD" });
    const b = await fetch(LOCAL_ORT + "ort-wasm-simd-threaded.mjs", { method: "HEAD" });
    return isJs(a) && isJs(b);
  }
  function ortBase() {
    if (window.COTTON_ORT_BASE) return Promise.resolve(abs(window.COTTON_ORT_BASE));
    if (!ortBasePromise) ortBasePromise = (async () => {
      let saved = null; try { saved = localStorage.getItem("ortBase"); } catch (e) { /* ignore */ }
      try {
        const b = (await probeLocalOrt()) ? LOCAL_ORT : ORT_CDN;
        try { localStorage.setItem("ortBase", b); } catch (e) { /* ignore */ }
        return b;
      } catch (e) { return saved || ORT_CDN; }
    })();
    return ortBasePromise;
  }
  async function offlineUrls() {
    const b = await ortBase();
    return [b + "ort.wasm.min.js", b + "ort-wasm-simd-threaded.mjs", b + "ort-wasm-simd-threaded.wasm",
      abs("static/model/best.onnx"), abs("static/model/labels.json")];
  }
  const FRESH_MS = 20 * 60 * 1000;           // a live capture is seconds old

  /* ------------------------------------------------------------ state */
  const S = { lang: "hi", view: "home", vm: null, last: null, ai: { state: "idle", err: "" }, labels: null,
              session: null, aiPromise: null, live: null, offlineReady: false, offlineBusy: false,
              installEvt: null, speaking: false, tab: "spectrum" };
  try { S.lang = localStorage.getItem("lang") || "hi"; } catch (e) { /* storage blocked */ }
  if (!STR[S.lang]) S.lang = "hi";
  const t = (k) => (STR[S.lang][k] != null ? STR[S.lang][k] : (STR.en[k] != null ? STR.en[k] : k));
  const cname = (n) => CLASS_NAMES[S.lang][n] || n;
  const online = () => navigator.onLine !== false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e[k] = v;
      else e.setAttribute(k, v === true ? "" : v);
    });
    kids.flat().forEach((c) => { if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c))); });
    return e;
  }
  let toastTimer = null;
  function toast(msg) {
    const old = $("toast"); if (old) old.remove();
    const n = el("div", { class: "toast", id: "toast", role: "status" }, msg);
    document.body.append(n);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => n.remove(), 4200);
  }

  /* ------------------------------------------------------------ device location */
  let geoPromise = Promise.resolve(null);
  function startGeo() {
    geoPromise = new Promise((res) => {
      if (!navigator.geolocation || !window.isSecureContext) return res(null);
      navigator.geolocation.getCurrentPosition((p) => res({ lat: p.coords.latitude, lon: p.coords.longitude }),
        () => res(null), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
    });
  }

  /* ------------------------------------------------------------ image helpers */
  async function fileToCanvas(file, maxSide) {
    maxSide = maxSide || 1024;
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
    catch (e) { bmp = await createImageBitmap(file); }
    const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * s)); c.height = Math.max(1, Math.round(bmp.height * s));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const out = { canvas: c, origW: bmp.width, origH: bmp.height };
    if (bmp.close) bmp.close();
    return out;
  }
  function metricsFromCanvas(c) {
    const s = Math.min(1, 256 / Math.max(c.width, c.height));
    const w = Math.max(8, Math.round(c.width * s)), h = Math.max(8, Math.round(c.height * s));
    const sm = document.createElement("canvas"); sm.width = w; sm.height = h;
    const ctx = sm.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(c, 0, 0, w, h);
    return D.qualityMetrics(ctx.getImageData(0, 0, w, h).data, w, h);
  }

  /* ------------------------------------------------------------ on-device model (ONNX) */
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = src; s.onload = res;
      s.onerror = () => rej(new Error("could not load " + src)); document.head.append(s);
    });
  }
  function ensureDevice() {
    if (S.session) return Promise.resolve(S.session);
    if (S.aiPromise) return S.aiPromise;
    S.ai = { state: "loading", err: "" }; renderFoot();
    S.aiPromise = (async () => {
      const lr = await fetch(abs("static/model/labels.json"));
      if (!lr.ok) throw new Error("model not prepared on the server yet");
      const labels = await lr.json();
      const base = await ortBase();
      if (!window.ort) await loadScript(base + "ort.wasm.min.js");
      window.ort.env.wasm.wasmPaths = base;
      window.ort.env.wasm.numThreads = 1;
      const mr = await fetch(abs("static/model/best.onnx"));
      if (!mr.ok) throw new Error("best.onnx not found");
      const sess = await window.ort.InferenceSession.create(await mr.arrayBuffer(), { executionProviders: ["wasm"] });
      S.labels = labels; S.session = sess; S.ai = { state: "ready", err: "" }; renderFoot();
      return sess;
    })().catch((e) => {
      S.ai = { state: "error", err: String((e && e.message) || e) }; S.aiPromise = null; renderFoot(); throw e;
    });
    return S.aiPromise;
  }
  const work = document.createElement("canvas"); work.width = work.height = D.INPUT;
  const wctx = work.getContext("2d", { willReadFrequently: true });
  async function deviceDetect(src, sw, sh) {
    const sess = S.session, lb = D.letterbox(sw, sh);
    wctx.fillStyle = "rgb(114,114,114)"; wctx.fillRect(0, 0, D.INPUT, D.INPUT);
    wctx.drawImage(src, 0, 0, sw, sh, lb.padX, lb.padY, lb.nw, lb.nh);
    const px = wctx.getImageData(0, 0, D.INPUT, D.INPUT).data;
    const tensor = new window.ort.Tensor("float32", D.toTensorData(px, D.INPUT), [1, 3, D.INPUT, D.INPUT]);
    const feeds = {}; feeds[sess.inputNames[0]] = tensor;
    const res = await sess.run(feeds);
    const o = res[sess.outputNames[0]];
    return D.decode(o.data, o.dims, S.labels.length, lb).map((d) => ({ name: S.labels[d.cls], conf: d.conf, box: [d.x1, d.y1, d.x2, d.y2] }));
  }
  async function serverDetectFrame(src, sw, sh) {
    const s = Math.min(1, 480 / Math.max(sw, sh));
    const c = document.createElement("canvas"); c.width = Math.round(sw * s); c.height = Math.round(sh * s);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.75));
    const fd = new FormData(); fd.append("image", blob, "frame.jpg");
    const r = await fetch("detect", { method: "POST", body: fd });
    if (!r.ok) throw new Error("detect " + r.status);
    return (await r.json()).boxes.map((b) => ({ name: b.name, conf: b.confidence, box: b.box }));
  }

  /* ------------------------------------------------------------ analysis of a photo */
  const FRIENDLY = { too_big: "tooBig", bad_image: "bad" };
  async function analyzeOnServer(opts, extra) {
    const fd = new FormData();
    fd.append("image", opts.file, opts.file.name || "leaf.jpg");
    fd.append("source", opts.source);
    if (opts.coords) { fd.append("lat", opts.coords.lat); fd.append("lon", opts.coords.lon); }
    Object.entries(extra || {}).forEach(([k, v]) => { if (v) fd.set(k, v); });
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
    let r;
    try { r = await fetch("predict", { method: "POST", body: fd, signal: ctl.signal }); }
    finally { clearTimeout(timer); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(d.error || "server"); e.fatal = !!FRIENDLY[d.error]; e.key = FRIENDLY[d.error] || "err"; throw e;
    }
    return {
      mode: "server", status: d.status, top: d.top, low: d.low_confidence, detections: d.detections,
      boxes: (d.boxes || []).map((b) => ({ name: b.name, conf: b.confidence, box: b.box })), location: d.location
    };
  }
  // Same rules as the server (geo_utils.py): live GPS -> photo GPS -> map link -> typed place. No internet: coordinates only.
  async function locateOnDevice(opts, extra) {
    extra = extra || {};
    const src = extra.source || opts.source;
    const coords = (extra.lat && extra.lon) ? { lat: parseFloat(extra.lat), lon: parseFloat(extra.lon) } : opts.coords;
    try {
      return await window.Geo.resolve({ file: opts.file, source: src, coords, place: extra.place, mapsLink: extra.maps_link, network: online() });
    } catch (e) {
      console.warn("location:", e);
      return { offline: !online(), source: null, lat: null, lon: null, place: null, temp: null, temp_is_now: false, problem: null };
    }
  }
  async function analyzeOnDevice(opts, canvas, extra) {
    await ensureDevice();
    const dets = await deviceDetect(canvas, canvas.width, canvas.height);
    const sum = D.summarize(dets);
    return {
      mode: "device", status: sum.status, top: sum.top, low: sum.low_confidence, detections: sum.detections, boxes: dets,
      location: await locateOnDevice(opts, extra)
    };
  }
  async function analyze(opts, extra) {
    stopSpeak();
    S.last = opts; S.view = "busy"; render();
    try {
      const { canvas, origW, origH } = await fileToCanvas(opts.file);
      const metrics = metricsFromCanvas(canvas);
      let vm = null, lastErr = null;
      if (online() && !STATIC) {
        try { vm = await analyzeOnServer(opts, extra); }
        catch (e) { if (e.fatal) throw e; lastErr = e; }
      }
      if (!vm) {
        try { vm = await analyzeOnDevice(opts, canvas, extra); }
        catch (e) { const er = new Error("offline"); er.key = online() ? "err" : "offNoModel"; er.cause = lastErr || e; throw er; }
      }
      vm.base = canvas; vm.metrics = metrics; vm.notes = opts.notes || [];
      const boxesN = vm.boxes.map((b) => ({ x1: b.box[0], y1: b.box[1], x2: b.box[2], y2: b.box[3] }));
      const topConf = vm.top ? vm.top.confidence : 0;
      vm.reasons = D.reasonCodes(metrics, { origW, origH, status: vm.status, boxes: boxesN });
      vm.state = D.looksNotALeaf(metrics, { status: vm.status, topConf }) ? "notleaf" : vm.status;
      S.vm = vm; S.view = "result"; S.tab = "spectrum"; render();
    } catch (e) {
      console.warn(e);
      S.view = "home"; render(); toast(t(e.key || "err"));
    }
  }

  /* ------------------------------------------------------------ painting the result images */
  const COL_BAD = "#ff3b30", COL_OK = "#2ecc71";
  function fitFont(ctx, text, size, weight, maxW) {
    let s = size;
    for (; s > 10; s -= 1) { ctx.font = weight + " " + s + 'px system-ui, "Noto Sans Devanagari", "Segoe UI", sans-serif'; if (ctx.measureText(text).width <= maxW) break; }
    return s;
  }
  function drawBoxes(ctx, boxes, W, H) {
    const fs = Math.max(13, Math.round(W / 40)), lw = Math.max(2, Math.round(W / 200));
    boxes.forEach((b) => {
      const x = b.box[0] * W, y = b.box[1] * H, w = (b.box[2] - b.box[0]) * W, h = (b.box[3] - b.box[1]) * H;
      const col = b.name === D.HEALTHY ? COL_OK : COL_BAD;
      ctx.lineWidth = lw + 2; ctx.strokeStyle = "#fff"; ctx.strokeRect(x, y, w, h);
      ctx.lineWidth = lw; ctx.strokeStyle = col; ctx.strokeRect(x, y, w, h);
      const label = cname(b.name) + " " + Math.round(b.conf * 100) + "%";
      ctx.font = "700 " + fs + 'px system-ui, "Noto Sans Devanagari", "Segoe UI", sans-serif';
      const tw = ctx.measureText(label).width + 12, th = fs + 10;
      const ly = y - th >= 0 ? y - th : y;
      ctx.fillStyle = col; ctx.fillRect(x, ly, Math.min(tw, W - x), th);
      ctx.fillStyle = "#fff"; ctx.textBaseline = "middle"; ctx.fillText(label, x + 6, ly + th / 2);
    });
  }
  function headline(vm) {
    let s = t(vm.state);
    if (vm.top && (vm.state === "infected" || vm.state === "healthy")) s += " · " + cname(vm.top.name) + " " + Math.round(vm.top.confidence * 100) + "%";
    return s;
  }
  function placeLine(vm) {
    const L = vm.location || {}; const parts = [];
    parts.push("📍 " + (L.place || t("unk")));
    parts.push("🌡 " + (L.temp == null ? "N/A" : L.temp.toFixed(1) + " °C" + (L.temp_is_now ? " (" + t("now") + ")" : "")));
    return parts.join("   ");
  }
  function drawBanner(ctx, vm, W) {
    const fs = Math.max(15, Math.round(W / 30)), pad = Math.round(fs * 0.6);
    const lines = [headline(vm), placeLine(vm)];
    const h = lines.length * Math.round(fs * 1.45) + pad;
    ctx.fillStyle = "rgba(0,0,0,.72)"; ctx.fillRect(0, 0, W, h);
    ctx.textBaseline = "middle";
    lines.forEach((ln, i) => {
      const size = fitFont(ctx, ln, fs, i === 0 ? 800 : 600, W - 2 * pad);
      ctx.fillStyle = i === 0 ? (vm.state === "infected" ? "#ff8a80" : vm.state === "healthy" ? "#8dffa8" : "#ffd27a") : "#fff";
      ctx.fillText(ln, pad, pad / 2 + Math.round(fs * 1.45) * (i + 0.5));
    });
  }
  function paint(vm, kind) {
    const base = vm.base, c = document.createElement("canvas");
    c.width = base.width; c.height = base.height; c.className = "view";
    const ctx = c.getContext("2d");
    if (kind === "spectrum") {
      const px = base.getContext("2d").getImageData(0, 0, base.width, base.height).data;
      ctx.putImageData(new ImageData(D.spectrumRGBA(px), base.width, base.height), 0, 0);
    } else ctx.drawImage(base, 0, 0);
    drawBoxes(ctx, vm.boxes, c.width, c.height);
    drawBanner(ctx, vm, c.width);
    return c;
  }

  /* ------------------------------------------------------------ voice */
  function speechText(vm) {
    const sp = STR[S.lang].speak, out = [];
    const pct = vm.top ? Math.round(vm.top.confidence * 100) : 0;
    if (vm.state === "infected") out.push(sp.infected.replace("{disease}", SPOKEN_NAMES[S.lang][vm.top.name] || vm.top.name).replace("{pct}", pct));
    else if (vm.state === "healthy") out.push(sp.healthy.replace("{pct}", pct));
    else out.push(vm.state === "notleaf" ? sp.notleaf : sp.unknown);
    const L = vm.location || {};
    if (L.source && L.place && !vm.location.offline) out.push(sp.place.replace("{place}", L.place));
    if (L.temp != null) out.push(sp.temp.replace("{t}", Math.round(L.temp)));
    if (vm.state === "infected" || vm.low) out.push(sp.expert);
    return out.join(" ");
  }
  function stopSpeak() { try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (e) { /* ignore */ } S.speaking = false; }
  function pickVoice(lang) {
    const code = { en: "en-IN", hi: "hi-IN", mr: "mr-IN" }[lang];
    const vs = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
    const norm = (v) => v.lang.replace("_", "-").toLowerCase();
    let v = vs.find((x) => norm(x) === code.toLowerCase()) || vs.find((x) => norm(x).startsWith(lang));
    let exact = !!v;
    if (!v && lang === "mr") { v = vs.find((x) => norm(x).startsWith("hi")); }
    return { voice: v || null, exact: exact || !vs.length, code: v && !exact ? v.lang : code };
  }
  function speak(vm) {
    if (!window.speechSynthesis) { toast(t("novoiceAny")); return; }
    if (S.speaking) { stopSpeak(); renderResultActions(); return; }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(speechText(vm));
    const pv = pickVoice(S.lang);
    if (pv.voice) u.voice = pv.voice;
    u.lang = pv.code; u.rate = 0.9;
    if (!pv.exact) toast(t("novoice"));
    u.onend = u.onerror = () => { S.speaking = false; renderResultActions(); };
    S.speaking = true; speechSynthesis.speak(u); renderResultActions();
  }
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => { /* voices load lazily */ };

  /* ------------------------------------------------------------ share */
  // the address people should open (works at a site root and inside a sub-folder)
  function appUrl() { return location.origin + location.pathname.replace(/index\.html$/, ""); }
  function shareText(vm) {
    const L = vm.location || {};
    const lines = ["🌿 " + t("title"), headline(vm), placeLine(vm).replace(/ {3}/, "  ")];
    if (vm.state === "infected" || vm.low) lines.push(t("expert"));
    lines.push(appUrl());
    return lines.join("\n");
  }
  // "send to friends": the phone's share sheet, or WhatsApp (laptops without a share sheet)
  async function inviteApp() {
    const url = appUrl(), text = t("inviteMsg");
    try {
      if (navigator.share) { await navigator.share({ title: t("title"), text, url }); return; }
    } catch (e) { if (e && e.name === "AbortError") return; console.warn(e); }
    const w = window.open("https://wa.me/?text=" + encodeURIComponent(text + "\n" + url), "_blank", "noopener");
    if (!w) {
      try { await navigator.clipboard.writeText(text + "\n" + url); toast(t("inviteCopied")); } catch (e) { toast(t("shareFail")); }
    }
  }
  // free data we use must be credited (OpenStreetMap licence, Open-Meteo CC BY 4.0)
  function credits() {
    return el("p", { class: "muted credits" }, "Place: © ",
      el("a", { href: "https://www.openstreetmap.org/copyright", target: "_blank", rel: "noopener" }, "OpenStreetMap contributors"),
      " · Temperature: ", el("a", { href: "https://open-meteo.com/", target: "_blank", rel: "noopener" }, "Open-Meteo.com"), " (CC BY 4.0)");
  }
  function wrap(ctx, text, maxW) {
    const words = String(text).split(/\s+/), lines = []; let cur = "";
    words.forEach((w) => { const tst = cur ? cur + " " + w : w; if (ctx.measureText(tst).width > maxW && cur) { lines.push(cur); cur = w; } else cur = tst; });
    if (cur) lines.push(cur); return lines;
  }
  function buildCard(vm) {
    const W = 1080, pad = 44, colW = (W - pad * 3) / 2;
    const ann = paint(vm, "annotated"), spe = paint(vm, "spectrum");
    const ratio = ann.height / ann.width, imgH = Math.min(Math.round(colW * ratio), 720);
    const c = document.createElement("canvas"); c.width = W;
    const probe = c.getContext("2d");
    const font = (w, s) => w + " " + s + 'px system-ui, "Noto Sans Devanagari", "Segoe UI", sans-serif';
    probe.font = font(500, 30);
    const discLines = wrap(probe, t("disc"), W - pad * 2);
    c.height = 190 + imgH + 150 + discLines.length * 42 + 90;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#f6f4ec"; ctx.fillRect(0, 0, W, c.height);
    const col = vm.state === "infected" ? "#b3261e" : vm.state === "healthy" ? "#1f7a3d" : "#8a5a00";
    ctx.fillStyle = col; ctx.fillRect(0, 0, W, 150);
    ctx.textBaseline = "alphabetic"; ctx.fillStyle = "#fff";
    ctx.font = font(600, 30); ctx.fillText("🌿 " + t("title"), pad, 54);
    ctx.font = font(800, fitFont(ctx, headline(vm), 46, 800, W - 2 * pad)); ctx.fillText(headline(vm), pad, 112);
    let y = 190;
    [ann, spe].forEach((im, i) => {
      const x = pad + i * (colW + pad);
      ctx.drawImage(im, 0, 0, im.width, im.height, x, y, colW, Math.min(imgH, colW * ratio));
    });
    y += imgH + 56;
    ctx.fillStyle = "#1b2a1f"; ctx.font = font(700, fitFont(ctx, placeLine(vm), 38, 700, W - 2 * pad)); ctx.fillText(placeLine(vm), pad, y);
    y += 70; ctx.fillStyle = "#5c6b60"; ctx.font = font(500, 30);
    discLines.forEach((ln) => { ctx.fillText(ln, pad, y); y += 42; });
    ctx.fillStyle = "#1f7a3d"; ctx.font = font(700, 28); ctx.fillText(location.origin, pad, c.height - 36);
    return c;
  }
  async function share(vm) {
    try {
      const card = buildCard(vm);
      const blob = await new Promise((r) => card.toBlob(r, "image/png"));
      const file = new File([blob], "cotton-leaf-result.png", { type: "image/png" });
      const text = shareText(vm);
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: t("shareText"), text });
      } else {
        const a = el("a", { href: URL.createObjectURL(blob), download: "cotton-leaf-result.png" });
        document.body.append(a); a.click(); a.remove();
        try { await navigator.clipboard.writeText(text); } catch (e) { /* clipboard blocked */ }
        toast(t("copied"));
      }
    } catch (e) { if (!e || e.name !== "AbortError") { console.warn(e); toast(t("shareFail")); } }
  }

  /* ------------------------------------------------------------ screens */
  function renderHeader() {
    $("h-title").textContent = t("title"); $("h-tag").textContent = t("tagline");
    $("cam-shot").textContent = t("cap"); $("cam-cancel").textContent = t("cancel");
    $("langs").replaceChildren(...[["hi", "हिन्दी"], ["mr", "मराठी"], ["en", "English"]].map(([k, label]) =>
      el("button", { class: "chip", type: "button", "aria-pressed": String(S.lang === k), lang: k, onclick: () => setLang(k) }, label)));
    const on = online();
    $("netpill").className = "pill" + (on ? "" : " off");
    $("netpill").replaceChildren(el("i"), on ? t("pillOn") : t("pillOff"));
  }
  function setLang(k) {
    S.lang = k; try { localStorage.setItem("lang", k); } catch (e) { /* ignore */ }
    stopSpeak();
    if (S.view === "live" || S.view === "busy") { document.documentElement.lang = k; renderHeader(); renderFoot(); return; }
    render();
  }

  function renderHome(main) {
    main.append(
      el("div", { class: "actions" },
        el("button", { class: "act take", type: "button", id: "b-take", onclick: onTake },
          el("span", { class: "ic", "aria-hidden": "true" }, "📷"), el("div", {}, el("b", {}, t("take")), el("span", { class: "sub" }, t("takeSub")))),
        el("button", { class: "act", type: "button", id: "b-pick", onclick: () => $("in-pick").click() },
          el("span", { class: "ic", "aria-hidden": "true" }, "🖼️"), el("div", {}, el("b", {}, t("pick")), el("span", { class: "sub" }, t("pickSub")))),
        el("button", { class: "act", type: "button", id: "b-live", onclick: startLive },
          el("span", { class: "ic", "aria-hidden": "true" }, "🎥"), el("div", {}, el("b", {}, t("live")), el("span", { class: "sub" }, t("liveSub"))))),
      el("div", { class: "card" }, el("h2", {}, t("tipsTitle")),
        el("ul", { class: "tips" }, [["🌿", "tip1"], ["☀️", "tip2"], ["✋", "tip3"]].map(([ic, k]) =>
          el("li", {}, el("span", { class: "n", "aria-hidden": "true" }, ic), el("span", {}, t(k)))))),
      el("div", { class: "card invite" },
        el("button", { class: "btn primary wide", type: "button", id: "b-invite", onclick: inviteApp }, "📲 " + t("invite")),
        el("div", { class: "muted", style: "margin-top:8px;text-align:center" }, t("inviteSub"))),
      el("p", { class: "muted", style: "margin:14px 4px 0" }, t("disc")), credits());
  }
  function renderBusy(main) {
    main.append(el("div", { class: "card spin", role: "status" }, el("div", { class: "leafspin", "aria-hidden": "true" }, "🍃"),
      el("b", {}, t("analyzing")), el("span", { class: "muted" }, t("analyzingSub"))));
  }

  function gauge(pct) {
    const NS = "http://www.w3.org/2000/svg", r = 42, c = 2 * Math.PI * r;
    const svg = document.createElementNS(NS, "svg"); svg.setAttribute("viewBox", "0 0 100 100"); svg.setAttribute("aria-hidden", "true");
    const mk = (cls, extra) => { const o = document.createElementNS(NS, "circle"); o.setAttribute("cx", 50); o.setAttribute("cy", 50); o.setAttribute("r", r);
      o.setAttribute("fill", "none"); o.setAttribute("stroke-width", 10); Object.entries(extra).forEach(([k, v]) => o.setAttribute(k, v)); return o; };
    svg.append(mk("bg", { stroke: "currentColor", opacity: ".18" }),
      mk("fg", { stroke: "currentColor", "stroke-linecap": "round", "stroke-dasharray": c, "stroke-dashoffset": c * (1 - pct / 100) }));
    return el("div", { class: "gauge", role: "img", "aria-label": t("conf") + " " + pct + "%" }, svg,
      el("div", { class: "t" }, el("div", {}, pct + "%", el("small", {}, t("conf")))));
  }

  function renderResult(main) {
    const vm = S.vm, L = vm.location || {};
    const face = { infected: "⚠️", healthy: "✅", unknown: "❓", notleaf: "🚫" }[vm.state];
    const hasTop = vm.top && (vm.state === "infected" || vm.state === "healthy");
    const sc = el("section", { class: "card status " + vm.state, "aria-live": "polite" },
      el("div", {}, el("div", { class: "face", "aria-hidden": "true" }, face), el("div", { class: "big" }, t(vm.state)),
        hasTop ? el("div", { class: "sub" }, cname(vm.top.name)) : null,
        vm.low && hasTop ? el("div", { class: "note", style: "color:inherit;background:rgba(255,255,255,.55)" }, t("lowconf")) : null),
      hasTop ? gauge(Math.round(vm.top.confidence * 100)) : null);
    main.append(sc);

    // photo check + reasons
    const pc = el("section", { class: "card" }, el("h2", {}, t("photoCheck")));
    if (!vm.reasons.length && !(vm.state === "unknown" || vm.state === "notleaf")) pc.append(el("div", { class: "note ok-note", style: "margin-top:0" }, "✅ " + t("photoOk")));
    else {
      pc.append(el("div", { class: "muted" }, t("reasonsIntro")), el("ul", { class: "reasons" }, vm.reasons.map((r) => el("li", {}, t("r_" + r)))));
      if (!vm.reasons.length) pc.append(el("div", { class: "note" }, t("r_nomodel")));
    }
    main.append(pc);

    // images
    const tabs = el("div", { class: "tabs", role: "tablist" });
    const holder = el("div");
    const cache = {};
    const show = (k) => {
      S.tab = k; cache[k] = cache[k] || paint(vm, k);
      holder.replaceChildren(cache[k]);
      [...tabs.children].forEach((b) => b.setAttribute("aria-selected", String(b.dataset.k === k)));
    };
    ["spectrum", "annotated"].forEach((k) => tabs.append(el("button", { class: "tab", type: "button", role: "tab", "data-k": k, onclick: () => show(k) }, t(k))));
    main.append(el("section", { class: "card" }, tabs, holder,
      el("div", { class: "muted", style: "margin-top:8px" }, vm.mode === "device" ? t("modeDevice") : t("modeServer"))));
    show(S.tab);

    // place + temperature
    const lc = el("section", { class: "card" });
    lc.append(el("div", { class: "facts" },
      el("div", { class: "fact" }, el("span", { class: "ic", "aria-hidden": "true" }, "📍"), el("div", {}, el("small", {}, t("loc")), el("b", {}, L.place || t("unk")))),
      el("div", { class: "fact" }, el("span", { class: "ic", "aria-hidden": "true" }, "🌡️"), el("div", {}, el("small", {}, t("temp")),
        el("b", {}, L.temp == null ? "N/A" : L.temp.toFixed(1) + " °C" + (L.temp_is_now ? " (" + t("now") + ")" : ""))))));
    if (L.source) lc.append(el("div", { class: "kv", style: "margin-top:8px" }, el("span", { class: "muted" }, t("src")), el("b", {}, (t("srcs")[L.source]) || L.source)));
    (vm.notes || []).forEach((n) => lc.append(el("div", { class: "note" }, n)));
    if (L.offline) lc.append(el("div", { class: "note" }, t("offNoLoc")));
    else if (!L.source) {
      lc.append(el("div", { class: "note" }, t("nogps")));
      if (L.problem === "place") lc.append(el("div", { class: "note" }, t("notfound")));
      if (L.problem === "link") lc.append(el("div", { class: "note" }, t("linkbad")));
      if (L.problem === "linkshort") lc.append(el("div", { class: "note" }, t("linkShort")));
      let saved = ""; try { saved = localStorage.getItem("lastPlace") || ""; } catch (e) { /* ignore */ }
      const place = el("input", { type: "text", id: "f-place", placeholder: t("placePh"), "aria-label": t("placePh"), autocomplete: "off", value: saved });
      const link = el("input", { type: "text", id: "f-link", placeholder: t("linkPh"), "aria-label": t("linkPh"), autocomplete: "off" });
      lc.append(place, link,
        el("button", { class: "btn primary wide", type: "button", style: "margin-top:10px", onclick: () => {
          const p = place.value.trim(); try { if (p) localStorage.setItem("lastPlace", p); } catch (e) { /* ignore */ }
          analyze(S.last, { place: p, maps_link: link.value.trim() }); } }, t("update")),
        el("button", { class: "btn ghost wide", type: "button", id: "f-here", style: "margin-top:10px", onclick: async () => {
          startGeo(); const c = await geoPromise;
          if (!c) { toast(window.isSecureContext ? t("noperm") : t("insecure")); return; }
          analyze(S.last, { source: "device", lat: String(c.lat), lon: String(c.lon) }); } }, "📍 " + t("here")));
    }
    if (vm.state !== "notleaf") main.append(lc);   // a place is pointless when the photo is not a leaf

    // all detections
    if (vm.detections.length > 1) {
      const dc = el("section", { class: "card" }, el("h2", {}, t("detections")));
      vm.detections.forEach((d) => dc.append(el("div", { class: "kv" }, el("span", {}, cname(d.name)), el("b", {}, Math.round(d.confidence * 100) + "%"))));
      main.append(dc);
    }

    main.append(el("div", { class: "row", id: "r-actions", style: "margin-top:14px" }));
    renderResultActions();
    main.append(el("p", { class: "muted", style: "margin:14px 4px 0" }, t("disc")), credits());
  }
  function renderResultActions() {
    const box = $("r-actions"); if (!box || !S.vm) return;
    box.replaceChildren(
      el("button", { class: "btn primary", type: "button", id: "b-listen", onclick: () => speak(S.vm) }, S.speaking ? "⏹ " + t("stopListen") : "🔊 " + t("listen")),
      el("button", { class: "btn ghost", type: "button", id: "b-share", onclick: () => share(S.vm) }, "📤 " + t("share")),
      el("button", { class: "btn ghost", type: "button", id: "b-again", onclick: goHome }, "🔁 " + t("again")));
  }

  /* ------------------------------------------------------------ foot (offline + install) */
  async function offlineIsReady() {
    if (!window.caches) return false;
    try {
      const c = await caches.open(OFFLINE_CACHE), have = new Set((await c.keys()).map((k) => k.url));
      return (await offlineUrls()).every((u) => have.has(new URL(u, location.href).href));
    } catch (e) { return false; }
  }
  async function downloadOffline() {
    if (S.offlineBusy) return;
    if (!online()) { toast(t("offNeed")); return; }
    S.offlineBusy = true; renderFoot();
    try {
      const c = await caches.open(OFFLINE_CACHE);
      for (const u of await offlineUrls()) {
        const r = await fetch(u, { mode: u.startsWith("http") ? "cors" : "same-origin" });
        if (!r.ok) throw new Error(u + " " + r.status);
        await c.put(u, r);
      }
      S.offlineReady = true;
    } catch (e) { console.warn(e); toast(t("offFail")); }
    S.offlineBusy = false; renderFoot();
  }
  function renderFoot() {
    const f = $("foot"); if (!f) return;
    const ai = { idle: "aiIdle", loading: "aiLoading", ready: "aiReady", error: "aiError" }[S.ai.state];
    const off = el("section", { class: "card" }, el("h2", {}, "📴 " + t("offTitle")),
      S.offlineReady ? el("div", { class: "note ok-note", style: "margin-top:0" }, "✅ " + t("offReady"))
        : el("button", { class: "btn ghost wide", type: "button", id: "b-offline", disabled: S.offlineBusy, onclick: downloadOffline }, S.offlineBusy ? t("offBusy") : "⬇️ " + t("offBtn")),
      el("div", { class: "muted", style: "margin-top:8px" }, t("aiStatus") + ": " + t(ai) + (S.ai.state === "error" ? " (" + S.ai.err.slice(0, 80) + ")" : "")));
    const kids = [];
    if (S.view === "home") kids.push(off);
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
    if (S.installEvt) kids.push(el("button", { class: "btn primary wide", type: "button", id: "b-install", onclick: async () => {
      S.installEvt.prompt(); try { await S.installEvt.userChoice; } catch (e) { /* ignore */ } S.installEvt = null; renderFoot(); } }, "📲 " + t("install")));
    else if (ios && S.view === "home") kids.push(el("div", { class: "muted" }, "📲 " + t("iosInstall")));
    f.replaceChildren(...kids);
  }
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.installEvt = e; renderFoot(); });
  window.addEventListener("online", () => { renderHeader(); });
  window.addEventListener("offline", () => { renderHeader(); });

  /* ------------------------------------------------------------ Take photo (phone camera / laptop webcam) */
  const isTouch = matchMedia("(pointer:coarse)").matches;
  let camStream = null;
  async function openWebcam() {
    const dlg = $("cam-dlg"), vid = $("cam-video");
    try { camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false }); }
    catch (e) { toast(t("nocam")); return; }
    vid.srcObject = camStream; dlg.showModal();
  }
  function closeWebcam() {
    if (camStream) { camStream.getTracks().forEach((x) => x.stop()); camStream = null; }
    $("cam-video").srcObject = null; if ($("cam-dlg").open) $("cam-dlg").close();
  }
  async function webcamShot() {
    const vid = $("cam-video"); if (!vid.videoWidth) return;
    const c = document.createElement("canvas"); c.width = vid.videoWidth; c.height = vid.videoHeight;
    c.getContext("2d").drawImage(vid, 0, 0); closeWebcam();
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92));
    const file = new File([blob], "webcam.jpg", { type: "image/jpeg", lastModified: Date.now() });
    const coords = await geoPromise, notes = [];
    if (!coords) notes.push(window.isSecureContext ? t("noperm") : t("insecure"));
    analyze({ file, source: "camera", coords, notes });
  }
  function onTake() {
    startGeo();
    if (!isTouch && window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) openWebcam();
    else $("in-cam").click();
  }

  /* ------------------------------------------------------------ live camera */
  function summaryKey(d) { return d.status + ":" + (d.top ? d.top.name : ""); }
  function updateLiveChip(L, chip, dets) {
    const sum = D.summarize(dets.map((d) => ({ name: d.name, conf: d.conf })));
    L.hist.push(sum); if (L.hist.length > 5) L.hist.shift();
    const counts = {}; L.hist.forEach((h) => { counts[summaryKey(h)] = (counts[summaryKey(h)] || 0) + 1; });
    const [key, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    const h = L.hist.slice().reverse().find((x) => summaryKey(x) === key);
    chip.className = "livechip";
    if (n < 3 && L.hist.length >= 3) { chip.textContent = t("liveWait"); return; }
    if (h.status === "unknown") { chip.textContent = t("liveNoLeaf"); return; }
    chip.className = "livechip " + (h.status === "infected" ? "bad" : "good");
    chip.textContent = (h.status === "infected" ? "⚠️ " : "✅ ") + cname(h.top.name) + " " + Math.round(h.top.confidence * 100) + "%";
  }
  async function chooseEngine() {
    try {
      await Promise.race([ensureDevice(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 45000))]);
      return { name: "device", gap: 120, detect: deviceDetect };
    } catch (e) { console.warn("on-device model unavailable:", e); }
    return online() && !STATIC ? { name: "server", gap: 900, detect: serverDetectFrame } : null;
  }
  async function liveLoop(L, v, ov, chip) {
    const octx = ov.getContext("2d");
    while (L.on) {
      const t0 = performance.now();
      if (v.videoWidth && v.readyState >= 2) {
        try {
          const w = v.videoWidth, h = v.videoHeight;
          if (ov.width !== w) { ov.width = w; ov.height = h; }
          const dets = await L.engine.detect(v, w, h);
          if (!L.on) break;
          L.fails = 0; octx.clearRect(0, 0, w, h);
          drawBoxes(octx, dets, w, h); updateLiveChip(L, chip, dets);
        } catch (e) {
          console.warn(e);
          if (++L.fails >= 3) { toast(t("liveLost")); stopLive(true); return; }
        }
      }
      await sleep(Math.max(30, L.engine.gap - (performance.now() - t0)));
    }
  }
  function renderLive(main) {
    main.append(el("div", { class: "livebox" }, el("video", { id: "live-video", autoplay: true, playsinline: true, muted: true }),
        el("canvas", { id: "live-overlay" }), el("span", { class: "engine", id: "live-eng" }), el("div", { class: "livechip", id: "live-chip" }, t("liveLoading"))),
      el("div", { class: "row", style: "margin-top:12px" },
        el("button", { class: "btn primary", type: "button", id: "b-livecap", onclick: liveCapture }, "📸 " + t("liveCapture")),
        el("button", { class: "btn danger", type: "button", id: "b-livestop", onclick: () => stopLive(true) }, "⏹ " + t("liveStop"))));
  }
  async function startLive() {
    stopSpeak(); startGeo();
    S.view = "live"; render();
    const v = $("live-video"), ov = $("live-overlay"), chip = $("live-chip"), eng = $("live-eng");
    const L = S.live = { on: true, stream: null, hist: [], fails: 0, engine: null };
    try {
      L.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    } catch (e) { toast(t("liveErr")); stopLive(true); return; }
    if (!L.on) { L.stream.getTracks().forEach((x) => x.stop()); return; }
    v.srcObject = L.stream; try { await v.play(); } catch (e) { /* autoplay blocked */ }
    L.engine = await chooseEngine();
    if (!L.engine) { toast(t("liveErr")); stopLive(true); return; }
    if (!L.on) return;
    eng.textContent = L.engine.name === "device" ? t("engDevice") : t("engServer");
    chip.textContent = t("liveNoLeaf");
    liveLoop(L, v, ov, chip);
  }
  function stopLive(goBack) {
    const L = S.live;
    if (L) { L.on = false; if (L.stream) L.stream.getTracks().forEach((x) => x.stop()); }
    S.live = null;
    if (goBack) goHome();
  }
  async function liveCapture() {
    const L = S.live, v = $("live-video"); if (!L || !v || !v.videoWidth) return;
    const c = document.createElement("canvas"); c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92));
    stopLive(false);
    const coords = await geoPromise, notes = [];
    if (!coords) notes.push(window.isSecureContext ? t("noperm") : t("insecure"));
    analyze({ file: new File([blob], "live.jpg", { type: "image/jpeg", lastModified: Date.now() }), source: "camera", coords, notes });
  }

  /* ------------------------------------------------------------ routing */
  function goHome() { stopSpeak(); S.view = "home"; S.vm = null; render(); window.scrollTo({ top: 0 }); }
  function render() {
    document.documentElement.lang = S.lang; document.title = t("title");
    renderHeader();
    const main = $("screen"); main.replaceChildren();
    if (S.view === "home") renderHome(main);
    else if (S.view === "busy") renderBusy(main);
    else if (S.view === "result") renderResult(main);
    else if (S.view === "live") renderLive(main);
    renderFoot();
  }

  /* ------------------------------------------------------------ wiring */
  $("in-pick").onchange = (e) => {
    const file = e.target.files[0]; e.target.value = ""; if (!file) return;
    analyze({ file, source: "upload", coords: null, notes: [] });
  };
  $("in-cam").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = ""; if (!file) return;
    const notes = []; let coords = null;
    if (Date.now() - file.lastModified >= FRESH_MS) notes.push(t("old"));
    else { coords = await geoPromise; if (!coords) notes.push(window.isSecureContext ? t("noperm") : t("insecure")); }
    analyze({ file, source: "camera", coords, notes });
  };
  $("cam-shot").onclick = webcamShot; $("cam-cancel").onclick = closeWebcam;
  $("cam-dlg").addEventListener("cancel", closeWebcam);

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("service worker:", e));
  offlineIsReady().then((r) => { S.offlineReady = r; renderFoot(); });
  // no server to fall back on: start loading the model in the background so the first photo is quick
  if (STATIC && online()) setTimeout(() => { ensureDevice().catch(() => { /* shown in the status line */ }); }, 1200);
  window.__cotton = S;   // handy for debugging in the console
  render();
})();
