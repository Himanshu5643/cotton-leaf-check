"""
Converts the trained model (best.pt) into the files the in-browser / offline mode needs:
    static/model/best.onnx    (the model, ONNX format)
    static/model/labels.json  (class names in the model's order)

Runs automatically when the app starts (only if the files are missing or best.pt is newer).
Manual run:  python export_onnx.py
Needs internet the first time (ultralytics installs the `onnx` package by itself).
"""
import json
import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.environ.get("MODEL_PATH", os.path.join(HERE, "best.pt"))
OUT_DIR = os.path.join(HERE, "static", "model")
ONNX_PATH = os.path.join(OUT_DIR, "best.onnx")
LABELS_PATH = os.path.join(OUT_DIR, "labels.json")


def is_current():
    return (os.path.exists(ONNX_PATH) and os.path.exists(LABELS_PATH)
            and os.path.getmtime(ONNX_PATH) >= os.path.getmtime(MODEL_PATH))


def export(force=False):
    if not force and is_current():
        return ONNX_PATH
    from ultralytics import YOLO
    os.makedirs(OUT_DIR, exist_ok=True)
    model = YOLO(MODEL_PATH)
    names = [model.names[i] for i in range(len(model.names))]
    produced = model.export(format="onnx", imgsz=640, opset=12, simplify=False, dynamic=False)
    shutil.copyfile(produced, ONNX_PATH)
    with open(LABELS_PATH, "w", encoding="utf-8") as f:   # written last: its presence means "ready"
        json.dump(names, f, ensure_ascii=False)
    return ONNX_PATH


if __name__ == "__main__":
    print("Exported:", export(force=True))
