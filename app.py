"""
Cotton Leaf Check - web app (phone, laptop, offline-capable).

Run:   python app.py          (put best.pt next to this file, or set MODEL_PATH)
Open:  http://localhost:5000  (opens by itself)

Nothing the farmer sends (photo, location) is saved on the server.
"""
import base64
import io
import os
import threading

import cv2
import numpy as np
from flask import Flask, jsonify, make_response, render_template, request, send_from_directory
from PIL import Image, ImageOps

import export_onnx
from geo_utils import read_exif_gps_time, resolve_location_temp

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = export_onnx.MODEL_PATH
CONF = float(os.environ.get("CONF", "0.25"))   # minimum confidence to report a detection
LOW_CONF = 0.50                                 # below this the app asks for a clearer photo
HEALTHY_CLASS = "healthy"
APP_VERSION = "3.0"

Image.MAX_IMAGE_PIXELS = 60_000_000

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 12 * 1024 * 1024   # 12 MB upload limit
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0           # always fetch fresh scripts (no stale pages)

_model = None
_lock = threading.Lock()
ONNX = {"state": "idle", "error": ""}                 # state of the on-phone model export


def get_model():
    global _model
    if _model is None:
        from ultralytics import YOLO
        _model = YOLO(MODEL_PATH)
    return _model


# ------------------------------------------------------------------ on-phone model
def prepare_onnx():
    """Create static/model/best.onnx in the background so the offline / live mode can use it."""
    if export_onnx.is_current():
        ONNX.update(state="ready", error="")
        return
    ONNX.update(state="running", error="")
    try:
        export_onnx.export()
        ONNX.update(state="ready", error="")
    except Exception as e:  # missing onnx package, no internet on first run, ...
        app.logger.exception("ONNX export failed")
        ONNX.update(state="error", error=str(e)[:200])


def start_onnx_thread():
    if os.environ.get("NO_EXPORT"):
        return
    threading.Thread(target=prepare_onnx, daemon=True).start()


# ------------------------------------------------------------------ helpers
def encode_jpg(bgr, max_side=1024):
    h, w = bgr.shape[:2]
    if max(h, w) > max_side:
        s = max_side / max(h, w)
        bgr = cv2.resize(bgr, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return "data:image/jpeg;base64," + base64.b64encode(buf).decode()


def draw_banner(img, text, color):
    """Status text on a dark strip, one 'a | b | c' part per line. ASCII only (OpenCV fonts lack Hindi)."""
    font = cv2.FONT_HERSHEY_SIMPLEX
    w = img.shape[1]
    scale = max(0.5, w / 800)
    thick = 1 if scale < 0.9 else 2
    lines = []
    for part in text.split(" | "):
        s = scale
        while s > 0.35 and cv2.getTextSize(part, font, s, thick)[0][0] > w - 24:
            s -= 0.05
        lines.append((part, s))
    line_h = int(34 * scale) + 6
    cv2.rectangle(img, (0, 0), (w, line_h * len(lines) + 12), (0, 0, 0), -1)
    for i, (part, s) in enumerate(lines):
        cv2.putText(img, part, (12, line_h * (i + 1)), font, s, color, thick, cv2.LINE_AA)


def parse_float(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def read_image(data):
    img = Image.open(io.BytesIO(data))
    return ImageOps.exif_transpose(img).convert("RGB")  # phone photos are often rotated via EXIF


def run_model(img):
    """-> (bgr image, ultralytics result)"""
    bgr = cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR)
    with _lock:
        res = get_model().predict(source=bgr, conf=CONF, verbose=False)[0]
    return bgr, res


def boxes_payload(res):
    """Every detected box, coordinates normalised to 0..1 of the image (x1, y1, x2, y2)."""
    out = []
    for b in res.boxes:
        x1, y1, x2, y2 = (round(float(v), 4) for v in b.xyxyn[0].tolist())
        out.append({"name": res.names[int(b.cls[0])], "confidence": round(float(b.conf[0]), 4), "box": [x1, y1, x2, y2]})
    return out


def summarize(boxes):
    best = {}
    for b in boxes:
        best[b["name"]] = max(b["confidence"], best.get(b["name"], 0.0))
    detections = sorted(({"name": n, "confidence": c} for n, c in best.items()), key=lambda d: -d["confidence"])
    diseases = [d for d in detections if d["name"] != HEALTHY_CLASS]
    if not detections:
        status, top = "unknown", None
    elif diseases:  # any disease found wins over a "healthy" box elsewhere on the leaf
        status, top = "infected", diseases[0]
    else:
        status, top = "healthy", detections[0]
    return status, top, detections, (top is not None and top["confidence"] < LOW_CONF)


# ------------------------------------------------------------------ pages and app files
@app.get("/")
def index():
    return render_template("index.html", v=APP_VERSION, site_url=request.url_root)


@app.get("/sw.js")
def service_worker():
    r = make_response(send_from_directory(os.path.join(HERE, "static"), "sw.js", mimetype="text/javascript"))
    r.headers["Service-Worker-Allowed"] = "/"
    r.headers["Cache-Control"] = "no-cache"
    return r


@app.get("/manifest.webmanifest")
def manifest():
    return send_from_directory(os.path.join(HERE, "static"), "manifest.webmanifest", mimetype="application/manifest+json")


@app.get("/favicon.ico")
def favicon():
    return send_from_directory(os.path.join(HERE, "static", "icons"), "icon-192.png", mimetype="image/png")


@app.get("/health")
def health():
    return jsonify(ok=True)


@app.get("/model-status")
def model_status():
    return jsonify(state=ONNX["state"], error=ONNX["error"], version=APP_VERSION)


# ------------------------------------------------------------------ API
@app.post("/detect")
def detect():
    """Fast boxes-only check of one camera frame (live camera fallback when the phone cannot run the model)."""
    f = request.files.get("image")
    if not f:
        return jsonify(error="no_image"), 400
    try:
        img = read_image(f.read())
    except Exception:
        return jsonify(error="bad_image"), 400
    try:
        _, res = run_model(img)
    except Exception as e:
        app.logger.exception("inference failed")
        return jsonify(error="model_error", detail=str(e)[:200]), 500
    return jsonify(boxes=boxes_payload(res))


@app.post("/predict")
def predict():
    f = request.files.get("image")
    if not f:
        return jsonify(error="no_image"), 400
    data = f.read()
    try:
        img = read_image(data)
    except Exception:
        return jsonify(error="bad_image"), 400

    # ---- where / how warm: from the PHOTO, never from the server ----
    # "camera" = photo taken just now with this device; "device" = user pressed "photo was taken here"
    # on an existing photo. A plain gallery upload never uses the device position.
    src = request.form.get("source")
    live, live_time = None, None
    if src in ("camera", "device"):
        lat, lon = parse_float(request.form.get("lat")), parse_float(request.form.get("lon"))
        if lat is not None and lon is not None:
            live = (lat, lon)
        if src == "device":
            ex_lat, _, live_time = read_exif_gps_time(io.BytesIO(data))  # photo's own capture time, if any
            if ex_lat is not None:
                live = None  # the photo has its own GPS: that always wins over this device's position
    info = resolve_location_temp(
        io.BytesIO(data),  # EXIF must be read from the original bytes
        live_coords=live, live_time=live_time, live_is_capture=(src == "camera"),
        manual_place=request.form.get("place"),
        maps_link=request.form.get("maps_link"),
    )

    # ---- detection ----
    try:
        bgr, res = run_model(img)
    except Exception as e:  # missing model file, corrupt weights, ...
        app.logger.exception("inference failed")
        return jsonify(error="model_error", detail=str(e)[:200]), 500

    boxes = boxes_payload(res)
    status, top, detections, low_conf = summarize(boxes)
    payload = dict(
        status=status, low_confidence=low_conf, detections=detections, top=top, boxes=boxes,
        location={k: info.get(k) for k in ("place", "lat", "lon", "temp", "temp_is_now", "source", "problem", "label")},
    )

    # Server-drawn pictures are optional (the page draws its own, with Hindi/Marathi text): ?images=1
    if request.form.get("images") == "1":
        if status == "unknown":
            banner = f"Leaf/disease not recognised | {info['label']}"
        elif status == "healthy":
            banner = f"Healthy {top['confidence'] * 100:.0f}% | {info['label']}"
        else:
            found = ", ".join(f"{d['name']} {d['confidence'] * 100:.0f}%" for d in detections if d["name"] != HEALTHY_CLASS)
            banner = f"Infected: {found} | {info['label']}"
        annotated = res.plot()
        draw_banner(annotated, banner, (0, 255, 0))
        spectrum = cv2.applyColorMap(cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY), cv2.COLORMAP_JET)
        try:
            spectrum = res.plot(img=spectrum)
        except Exception:
            pass
        draw_banner(spectrum, banner, (255, 255, 255))
        payload.update(banner=banner, images={"annotated": encode_jpg(annotated), "spectrum": encode_jpg(spectrum)})
    return jsonify(payload)


@app.errorhandler(413)
def too_big(_):
    return jsonify(error="too_big"), 413


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    start_onnx_thread()
    if not os.environ.get("NO_BROWSER"):  # open the page automatically (set NO_BROWSER=1 on a server)
        import webbrowser
        threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{port}")).start()
    try:
        from waitress import serve
        print(f"Serving on http://0.0.0.0:{port}")
        serve(app, host="0.0.0.0", port=port, threads=4)
    except ImportError:
        app.run(host="0.0.0.0", port=port)
