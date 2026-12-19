/*
 * detect.js - everything that is not UI:
 *   - YOLOv8 ONNX output decoding + NMS (so the model can run inside the phone/browser)
 *   - the same result rules as the server (disease wins over a "healthy" box, etc.)
 *   - photo-quality checks and the reasons shown when a photo is "not a cotton leaf"
 *   - JET colour map (the "spectrum" image)
 * Works in the browser (window.Detect) and in Node (module.exports) so it can be unit-tested.
 */
(function (root) {
  "use strict";

  const INPUT = 640;          // size the model was exported with
  const CONF = 0.25;          // minimum confidence to report a detection (same as the server)
  const IOU = 0.7;            // NMS overlap threshold (ultralytics default)
  const LOW_CONF = 0.5;       // below this the app asks for a clearer photo
  const HEALTHY = "healthy";

  /* ---------- geometry ---------- */
  function letterbox(w, h, size) {
    size = size || INPUT;
    const scale = Math.min(size / w, size / h);
    const nw = Math.round(w * scale), nh = Math.round(h * scale);
    return { w: w, h: h, size: size, scale: scale, nw: nw, nh: nh,
             padX: Math.floor((size - nw) / 2), padY: Math.floor((size - nh) / 2) };
  }

  /* RGBA pixels (already letterboxed to size x size) -> Float32 CHW in 0..1 */
  function toTensorData(rgba, size) {
    size = size || INPUT;
    const n = size * size, out = new Float32Array(3 * n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      out[i] = rgba[p] / 255;
      out[n + i] = rgba[p + 1] / 255;
      out[2 * n + i] = rgba[p + 2] / 255;
    }
    return out;
  }

  /* ---------- decoding ---------- */
  function iouOf(a, b) {
    const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1);
    const x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const ua = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
    return ua > 0 ? inter / ua : 0;
  }

  function nms(boxes, iou) {
    iou = iou == null ? IOU : iou;
    const sorted = boxes.slice().sort(function (a, b) { return b.conf - a.conf; });
    const keep = [];
    for (let i = 0; i < sorted.length; i++) {
      let ok = true;
      for (let j = 0; j < keep.length; j++) {
        if (keep[j].cls === sorted[i].cls && iouOf(keep[j], sorted[i]) > iou) { ok = false; break; }
      }
      if (ok) keep.push(sorted[i]);
      if (keep.length >= 100) break;
    }
    return keep;
  }

  /*
   * data: Float32Array from the model, dims: e.g. [1, 4+nc, 8400] (ultralytics export)
   * or [1, 8400, 4+nc]. Returns boxes normalised to 0..1 of the ORIGINAL image.
   */
  function decode(data, dims, nc, lb, opts) {
    opts = opts || {};
    const conf = opts.conf == null ? CONF : opts.conf;
    const A = dims[dims.length - 2], B = dims[dims.length - 1];
    const ch = 4 + nc;
    let n, at;
    if (A === ch) { n = B; at = function (c, i) { return data[c * n + i]; }; }
    else if (B === ch) { n = A; at = function (c, i) { return data[i * ch + c]; }; }
    else throw new Error("Unexpected model output shape [" + dims.join(",") + "] for " + nc + " classes");

    const cand = [];
    for (let i = 0; i < n; i++) {
      let best = -1, bi = 0;
      for (let c = 0; c < nc; c++) {
        const s = at(4 + c, i);
        if (s > best) { best = s; bi = c; }
      }
      if (best < conf) continue;
      const cx = at(0, i), cy = at(1, i), w = at(2, i), h = at(3, i);
      let x1 = (cx - w / 2 - lb.padX) / lb.scale, y1 = (cy - h / 2 - lb.padY) / lb.scale;
      let x2 = (cx + w / 2 - lb.padX) / lb.scale, y2 = (cy + h / 2 - lb.padY) / lb.scale;
      x1 = Math.min(Math.max(x1, 0), lb.w); x2 = Math.min(Math.max(x2, 0), lb.w);
      y1 = Math.min(Math.max(y1, 0), lb.h); y2 = Math.min(Math.max(y2, 0), lb.h);
      if (x2 - x1 < 1 || y2 - y1 < 1) continue;
      cand.push({ cls: bi, conf: best, x1: x1 / lb.w, y1: y1 / lb.h, x2: x2 / lb.w, y2: y2 / lb.h });
    }
    cand.sort(function (a, b) { return b.conf - a.conf; });
    return nms(cand.slice(0, 300), opts.iou);
  }

  /* ---------- result rules (identical to the server) ---------- */
  function summarize(dets) {
    // dets: [{name, conf}] ; one entry per class = highest confidence
    const best = {};
    dets.forEach(function (d) { best[d.name] = Math.max(d.conf, best[d.name] || 0); });
    const list = Object.keys(best).map(function (n) { return { name: n, confidence: best[n] }; })
      .sort(function (a, b) { return b.confidence - a.confidence; });
    const diseases = list.filter(function (d) { return d.name !== HEALTHY; });
    let status, top;
    if (!list.length) { status = "unknown"; top = null; }
    else if (diseases.length) { status = "infected"; top = diseases[0]; }
    else { status = "healthy"; top = list[0]; }
    return { status: status, top: top, detections: list,
             low_confidence: !!top && top.confidence < LOW_CONF };
  }

  /* ---------- photo quality / "is this a leaf?" ---------- */
  function rgb2hsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d > 0) {
      if (mx === r) h = ((g - b) / d) % 6;
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    return [h, mx === 0 ? 0 : d / mx, mx];
  }

  /* rgba: small copy of the photo (about 200-300 px wide). */
  function qualityMetrics(rgba, w, h) {
    const n = w * h, gray = new Float32Array(n);
    let sum = 0, green = 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      gray[i] = y; sum += y;
      const hsv = rgb2hsv(r, g, b);          // green / yellow-green / yellow = leaf-like colours
      if (hsv[0] >= 35 && hsv[0] <= 170 && hsv[1] >= 0.18 && hsv[2] >= 0.15) green++;
    }
    // sharpness = variance of the Laplacian (low = blurry)
    let m = 0, m2 = 0, cnt = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const l = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
        m += l; m2 += l * l; cnt++;
      }
    }
    const mean = cnt ? m / cnt : 0;
    return { brightness: sum / n, sharpness: cnt ? m2 / cnt - mean * mean : 0, green: green / n };
  }

  /*
   * Why might this photo not work? Returns reason codes, most important first.
   * ctx: { origW, origH, status, boxes:[{x1,y1,x2,y2}] }
   */
  function reasonCodes(m, ctx) {
    const r = [];
    if (ctx.origW && Math.min(ctx.origW, ctx.origH) < 300) r.push("small");
    if (m.green < 0.08) r.push("noplant");
    if (m.brightness < 50) r.push("dark");
    else if (m.brightness > 215) r.push("bright");
    if (m.sharpness < 12) r.push("blur");
    if (m.green >= 0.08) {
      const biggest = (ctx.boxes || []).reduce(function (a, b) {
        return Math.max(a, (b.x2 - b.x1) * (b.y2 - b.y1));
      }, 0);
      if (m.green < 0.2 || (biggest > 0 && biggest < 0.04)) r.push("far");
    }
    if (ctx.status === "unknown" && m.green >= 0.08) r.push("nomodel");
    return r;
  }

  /* true when we are fairly sure the photo does not show a (green/yellow) leaf */
  function looksNotALeaf(m, ctx) {
    if (ctx.status === "unknown" && m.green < 0.08) return true;
    if (ctx.status !== "unknown" && ctx.topConf < 0.4 && m.green < 0.05) return true;
    return false;
  }

  /* ---------- spectrum (OpenCV COLORMAP_JET) ---------- */
  const JET = (function () {
    const c = function (x) { return Math.max(0, Math.min(1, x)); };
    const lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      lut[i * 3] = Math.round(c(1.5 - Math.abs(4 * v - 3)) * 255);
      lut[i * 3 + 1] = Math.round(c(1.5 - Math.abs(4 * v - 2)) * 255);
      lut[i * 3 + 2] = Math.round(c(1.5 - Math.abs(4 * v - 1)) * 255);
    }
    return lut;
  })();

  function spectrumRGBA(rgba) {
    const out = new Uint8ClampedArray(rgba.length);
    for (let p = 0; p < rgba.length; p += 4) {
      const g = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
      out[p] = JET[g * 3]; out[p + 1] = JET[g * 3 + 1]; out[p + 2] = JET[g * 3 + 2]; out[p + 3] = 255;
    }
    return out;
  }

  const api = { INPUT: INPUT, CONF: CONF, IOU: IOU, LOW_CONF: LOW_CONF, HEALTHY: HEALTHY,
                letterbox: letterbox, toTensorData: toTensorData, decode: decode, nms: nms,
                summarize: summarize, qualityMetrics: qualityMetrics, reasonCodes: reasonCodes,
                looksNotALeaf: looksNotALeaf, spectrumRGBA: spectrumRGBA, rgb2hsv: rgb2hsv };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Detect = api;
})(typeof window !== "undefined" ? window : globalThis);
