"use strict";
/* geo.js - where was this photo taken, and how warm was it there?  Runs in the browser (and in Node for tests).
   Same rules as geo_utils.py on the server; no server is needed:
     1. live GPS of the device at the moment of a camera capture
     2. GPS stored inside the photo (EXIF)
     3. Google Maps / WhatsApp link or "lat, lon" typed in (short maps.app.goo.gl links cannot be opened from a browser)
     4. town / village name typed in
   Otherwise the place is "Unknown": it never guesses.
   Free services, no key: OpenStreetMap Nominatim (place names), Open-Meteo (temperature). */
(function (root) {
  const TIMEOUT = 10000;
  const valid = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

  /* ------------------------------------------------------------ EXIF (JPEG) */
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

  function readExif(buf) {
    const none = { lat: null, lon: null, taken: null };
    try {
      const dv = new DataView(buf), len = dv.byteLength;
      if (len < 12 || dv.getUint16(0) !== 0xFFD8) return none;
      let p = 2, tiff = -1;
      while (p + 4 <= len) {
        if (dv.getUint8(p) !== 0xFF) break;
        const marker = dv.getUint8(p + 1);
        if (marker === 0xFF) { p += 1; continue; }
        if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { p += 2; continue; }
        if (marker === 0xDA || marker === 0xD9) break;
        const segLen = dv.getUint16(p + 2);
        if (marker === 0xE1 && p + 10 <= len && dv.getUint32(p + 4) === 0x45786966 && dv.getUint16(p + 8) === 0) { tiff = p + 10; break; }
        p += 2 + segLen;
      }
      if (tiff < 0) return none;
      const bo = dv.getUint16(tiff);
      const le = bo === 0x4949;
      if (!le && bo !== 0x4D4D) return none;
      if (dv.getUint16(tiff + 2, le) !== 42) return none;
      const u16 = (o) => dv.getUint16(tiff + o, le), u32 = (o) => dv.getUint32(tiff + o, le);
      const inRange = (o, n) => o >= 0 && tiff + o + n <= len;

      function readIFD(off) {
        const out = {};
        if (!inRange(off, 2)) return out;
        const n = Math.min(u16(off), 400);
        for (let i = 0; i < n; i++) {
          const e = off + 2 + i * 12;
          if (!inRange(e, 12)) break;
          const tag = u16(e), type = u16(e + 2), count = u32(e + 4), size = (TYPE_SIZE[type] || 1) * count;
          const at = size <= 4 ? e + 8 : u32(e + 8);
          if (count > 100000 || !inRange(at, size)) continue;
          out[tag] = { type, count, at };
        }
        return out;
      }
      const str = (en) => {
        let s = "";
        for (let i = 0; i < en.count; i++) { const c = dv.getUint8(tiff + en.at + i); if (c === 0) break; s += String.fromCharCode(c); }
        return s;
      };
      const rationals = (en) => {
        const r = [];
        for (let i = 0; i < en.count; i++) {
          const a = u32(en.at + i * 8), b = u32(en.at + i * 8 + 4); r.push(b ? a / b : 0);
        }
        return r;
      };
      const deg = (v, ref) => { const d = v[0] + (v[1] || 0) / 60 + (v[2] || 0) / 3600; return ref === "S" || ref === "W" ? -d : d; };

      const ifd0 = readIFD(u32(4));
      let lat = null, lon = null, taken = null;
      if (ifd0[0x8825]) {
        const gps = readIFD(u32(ifd0[0x8825].at));
        if (gps[2] && gps[4] && gps[2].type === 5 && gps[4].type === 5) {
          const la = deg(rationals(gps[2]), gps[1] ? str(gps[1]) : "N"), lo = deg(rationals(gps[4]), gps[3] ? str(gps[3]) : "E");
          if (valid(la, lo) && !(la === 0 && lo === 0)) { lat = la; lon = lo; }
        }
      }
      let raw = null;
      if (ifd0[0x8769]) {
        const sub = readIFD(u32(ifd0[0x8769].at));
        const en = sub[0x9003] || sub[0x9004];
        if (en && en.type === 2) raw = str(en);
      }
      if (!raw && ifd0[0x0132] && ifd0[0x0132].type === 2) raw = str(ifd0[0x0132]);
      if (raw) {
        const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(raw.trim());
        // camera time is local time at the photo's place: keep it as plain numbers, no timezone conversion
        if (m && +m[1] > 1970) taken = { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
      }
      return { lat, lon, taken };
    } catch (e) { return none; }
  }

  async function readExifFromFile(file) {
    try { return readExif(await file.slice(0, 600 * 1024).arrayBuffer()); }
    catch (e) { return { lat: null, lon: null, taken: null }; }
  }

  /* ------------------------------------------------------------ Maps links */
  const NUM = "(-?\\d{1,3}\\.\\d+)";
  const LINK_PATTERNS = [
    new RegExp("@" + NUM + "," + NUM),
    new RegExp("!3d" + NUM + "!4d" + NUM),
    new RegExp("[?&](?:q|ll|query|destination|center)=" + NUM + "(?:,|%2C)\\s*" + NUM),
    new RegExp("geo:" + NUM + "," + NUM),
    new RegExp("^\\s*" + NUM + "\\s*[, ]\\s*" + NUM + "\\s*$")
  ];
  const SHORT_HOSTS = ["maps.app.goo.gl", "goo.gl", "g.co"];

  function coordsFromText(text) {
    let s = String(text || "");
    try { s = decodeURIComponent(s); } catch (e) { /* keep as is */ }
    for (const re of LINK_PATTERNS) {
      const m = re.exec(s);
      if (m) { const lat = parseFloat(m[1]), lon = parseFloat(m[2]); if (valid(lat, lon)) return { lat, lon }; }
    }
    return null;
  }
  function isShortLink(text) {
    try { return SHORT_HOSTS.includes(new URL(String(text).trim()).hostname); } catch (e) { return false; }
  }
  function parseMapsLink(text) { return coordsFromText(String(text || "").trim().slice(0, 500)); }

  /* ------------------------------------------------------------ network helpers */
  async function getJson(url, fetchFn) {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT) : null;
    try {
      const r = await (fetchFn || fetch)(url, ctl ? { signal: ctl.signal } : {});
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } finally { if (timer) clearTimeout(timer); }
  }
  const qs = (o) => Object.entries(o).map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
  const pickCity = (a, fb) => a.city || a.town || a.village || a.county || a.state_district || fb || null;
  const cache = new Map();
  // only successful lookups are remembered, so a bad moment on the network does not stick
  const cached = async (key, fn) => { if (cache.has(key)) return cache.get(key); const v = await fn(); if (v) cache.set(key, v); return v; };

  async function reverseGeocode(lat, lon, fetchFn) {
    const la = lat.toFixed(5), lo = lon.toFixed(5);
    return cached("r" + la + "," + lo, async () => {
      try {
        const d = await getJson("https://nominatim.openstreetmap.org/reverse?" +
          qs({ lat: la, lon: lo, format: "jsonv2", zoom: 10, addressdetails: 1, "accept-language": "en" }), fetchFn);
        const a = d.address || {};
        const city = pickCity(a), state = a.state || null;
        return city || state ? { city, state } : null;
      } catch (e) { return null; }
    });
  }
  async function geocodePlace(name, fetchFn) {
    return cached("g" + name.toLowerCase(), async () => {
      for (const extra of [{ countrycodes: "in" }, {}]) {
        try {
          const arr = await getJson("https://nominatim.openstreetmap.org/search?" +
            qs(Object.assign({ q: name, format: "jsonv2", limit: 1, addressdetails: 1, "accept-language": "en" }, extra)), fetchFn);
          const hit = arr[0];
          if (hit) {
            const a = hit.address || {};
            const title = name.replace(/\b\w/g, (c) => c.toUpperCase());
            return { lat: parseFloat(hit.lat), lon: parseFloat(hit.lon), city: pickCity(a, title), state: a.state || null };
          }
        } catch (e) { /* try the next query */ }
      }
      return null;
    });
  }

  /* ------------------------------------------------------------ temperature */
  const pad2 = (n) => String(n).padStart(2, "0");
  const toDate = (t) => new Date(t.y, t.mo - 1, t.d, t.h, t.mi, t.s);
  const dayStr = (d) => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  const hourKey = (d) => dayStr(d) + "T" + pad2(d.getHours()) + ":00";

  async function getTemperature(lat, lon, when, fetchFn, nowFn) {
    try {
      const now = nowFn ? nowFn() : new Date();
      if (!when || when > now || now - when < 45 * 60 * 1000) {
        const d = await getJson("https://api.open-meteo.com/v1/forecast?" +
          qs({ latitude: lat, longitude: lon, current: "temperature_2m", timezone: "auto" }), fetchFn);
        const v = d.current.temperature_2m; return typeof v === "number" ? v : null;
      }
      const day = dayStr(when);
      const base = now - when < 80 * 86400000 ? "https://api.open-meteo.com/v1/forecast" : "https://archive-api.open-meteo.com/v1/archive";
      const h = (await getJson(base + "?" + qs({ latitude: lat, longitude: lon, hourly: "temperature_2m", timezone: "auto", start_date: day, end_date: day }), fetchFn)).hourly;
      let target = new Date(when.getFullYear(), when.getMonth(), when.getDate(), when.getHours(), 0, 0);
      if (when.getMinutes() >= 30) target = new Date(target.getTime() + 3600000);
      let key = hourKey(target);
      if (!h.time.includes(key)) key = hourKey(when);       // rounded into the next day
      const v = h.temperature_2m[h.time.indexOf(key)];
      return typeof v === "number" ? v : null;
    } catch (e) { return null; }
  }

  /* ------------------------------------------------------------ main */
  const coordText = (lat, lon) => lat.toFixed(4) + ", " + lon.toFixed(4);

  /* args: { file, source: "camera"|"device"|"upload", coords: {lat,lon}|null, place, mapsLink, network: bool, fetchFn, nowFn }
     returns the same shape the server's /predict gives in `location` (plus offline:true when there is no internet) */
  async function resolve(args) {
    const a = args || {};
    const src = a.source || "upload";
    const network = a.network !== false;
    let live = null, liveTime = null;
    if ((src === "camera" || src === "device") && a.coords && valid(a.coords.lat, a.coords.lon)) live = a.coords;
    const exif = a.file ? await readExifFromFile(a.file) : { lat: null, lon: null, taken: null };
    if (src === "device") { if (exif.lat != null) live = null; liveTime = exif.taken; }

    let lat = null, lon = null, taken = null, city = null, state = null, source = null, problem = null;
    if (live) { lat = live.lat; lon = live.lon; taken = liveTime; source = "live GPS"; }
    else if (exif.lat != null) { lat = exif.lat; lon = exif.lon; taken = exif.taken; source = "image GPS"; }
    else {
      if (a.mapsLink && a.mapsLink.trim()) {
        const c = parseMapsLink(a.mapsLink);
        if (c) { lat = c.lat; lon = c.lon; taken = exif.taken; source = "map link"; }
        else problem = isShortLink(a.mapsLink) ? "linkshort" : "link";
      }
      if (lat == null && a.place && a.place.trim() && network) {
        const g = await geocodePlace(a.place.trim().slice(0, 100), a.fetchFn);
        if (g) { lat = g.lat; lon = g.lon; city = g.city; state = g.state; taken = exif.taken; source = "entered place"; problem = null; }
        else problem = "place";
      }
    }
    const nothing = { lat: null, lon: null, city: null, state: null, place: null, temp: null, temp_is_now: false, source: null, problem, offline: !network };
    if (lat == null || lon == null) return nothing;

    if (!network) {   // coordinates are known, but a place name and temperature need internet
      return { lat, lon, city: null, state: null, place: coordText(lat, lon), temp: null, temp_is_now: false, source, problem: null, offline: true };
    }
    if (city == null) { const r = (await reverseGeocode(lat, lon, a.fetchFn)) || {}; city = r.city || null; state = r.state || null; }
    const when = taken ? toDate(taken) : null;
    const temp = await getTemperature(lat, lon, when, a.fetchFn, a.nowFn);
    const place = [city, state].filter(Boolean).join(", ") || coordText(lat, lon);
    const isNow = !when && !(source === "live GPS" && src === "camera");
    return { lat, lon, city, state, place, temp, temp_is_now: isNow && temp != null, source, problem: null, offline: false };
  }

  const Geo = { readExif, readExifFromFile, parseMapsLink, isShortLink, reverseGeocode, geocodePlace, getTemperature, resolve, _cache: cache };
  root.Geo = Geo;
  if (typeof module !== "undefined" && module.exports) module.exports = Geo;
})(typeof window !== "undefined" ? window : globalThis);
