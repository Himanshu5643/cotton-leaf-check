"""
Optional: download the in-browser AI engine (ONNX Runtime Web) into static/vendor/ so the app serves it itself
instead of relying on a public CDN. Run once with internet:   python download_ort.py
"""
import os
import urllib.request

VERSION = "1.22.0"
BASE = f"https://cdn.jsdelivr.net/npm/onnxruntime-web@{VERSION}/dist/"
FILES = ["ort.wasm.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static", "vendor")

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for name in FILES:
        dest = os.path.join(OUT, name)
        print("downloading", name, "...")
        urllib.request.urlretrieve(BASE + name, dest)
        print("  saved", os.path.getsize(dest) // 1024, "KB")
    print("Done. Restart the app.")
