"""
Builds the SERVERLESS version of the app into the folder  site/
Everything runs inside the visitor's phone / laptop browser (model, photo checks, place + temperature), so it can be
hosted for FREE as plain files: Hugging Face "Static" Space, GitHub Pages, Cloudflare Pages, Netlify...

Run it once on your computer (only the Python standard library is needed):
    python make_static_site.py
Options:
    --no-download   do not try to download the in-browser engine (the app then loads it from the jsDelivr CDN)
    --url ADDRESS   the public address of the site (used for the WhatsApp / link preview picture)

Needs first:  static/model/best.onnx and static/model/labels.json  (created the first time you run start_app.bat / app.py)
"""
import os
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SRC_STATIC = os.path.join(HERE, "static")
OUT = os.path.join(HERE, "site")

APP_FILES = ["app.js", "config.js", "detect.js", "geo.js", "i18n.js", "style.css", "og-image.png"]
# public address of the Hugging Face Static Space (override with --url when it changes)
DEFAULT_URL = "https://himanshu-5643-cotton-leaf-check.static.hf.space/"
ORT_FILES = ["ort.wasm.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]

SPACE_README = """---
title: Cotton Leaf Check
emoji: 🌿
colorFrom: green
colorTo: green
sdk: static
pinned: false
license: agpl-3.0
short_description: Cotton leaf disease check for farmers (Hindi voice, works offline)
---

# Cotton Leaf Check

Take or choose a photo of a cotton leaf and get the result (disease or healthy), the real place and temperature of the
photo, a spoken answer in Hindi / Marathi / English, and a share card. Works on phone and laptop, can be installed,
and works offline after one download. The AI model (YOLOv8n) runs inside your own browser, photos never leave your device.
Place name and temperature come from OpenStreetMap Nominatim and Open-Meteo.

Open the **direct app link** (https://<name>.static.hf.space), not the huggingface.co page, so that camera and GPS are allowed.

This is an aid, not a diagnosis. Confirm with an agriculture expert / KVK.

Licence: YOLOv8 (Ultralytics) is AGPL-3.0, so the source of this Space stays public. Dataset: Roboflow "cotton-disease-detection" v1, CC BY 4.0.
"""


def fail(msg):
    print("\nERROR: " + msg + "\n")
    sys.exit(1)


def ensure_model():
    onnx = os.path.join(SRC_STATIC, "model", "best.onnx")
    labels = os.path.join(SRC_STATIC, "model", "labels.json")
    if os.path.exists(onnx) and os.path.exists(labels):
        return onnx, labels
    print("The on-phone model is not prepared yet, trying to create it from best.pt ...")
    try:
        sys.path.insert(0, HERE)
        import export_onnx
        export_onnx.export()
    except Exception as e:  # ultralytics / onnx missing, no best.pt, ...
        fail("Could not create static/model/best.onnx (%s).\n"
             "Run start_app.bat once (it prepares the model), wait until the app opens, close it, then run this again." % e)
    if not (os.path.exists(onnx) and os.path.exists(labels)):
        fail("static/model/best.onnx was not created. Run start_app.bat once, then run this again.")
    return onnx, labels


def ensure_ort(download):
    vendor = os.path.join(SRC_STATIC, "vendor")
    have = all(os.path.exists(os.path.join(vendor, f)) for f in ORT_FILES)
    if have or not download:
        return have
    print("Downloading the in-browser engine (about 12 MB) ...")
    try:
        import download_ort
        os.makedirs(vendor, exist_ok=True)
        for name in download_ort.FILES:
            dest = os.path.join(vendor, name)
            print("  ", name)
            import urllib.request
            urllib.request.urlretrieve(download_ort.BASE + name, dest)
        return True
    except Exception as e:
        print("  could not download it (%s). The app will load the engine from the jsDelivr CDN instead." % e)
        return False


def site_url():
    url = DEFAULT_URL
    if "--url" in sys.argv:
        i = sys.argv.index("--url")
        if i + 1 < len(sys.argv):
            url = sys.argv[i + 1]
    return url if url.endswith("/") else url + "/"


def main():
    download = "--no-download" not in sys.argv
    onnx, labels = ensure_model()
    have_ort = ensure_ort(download)

    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    os.makedirs(os.path.join(OUT, "static", "model"))

    for f in APP_FILES:
        shutil.copyfile(os.path.join(SRC_STATIC, f), os.path.join(OUT, "static", f))
    with open(os.path.join(OUT, "static", "config.js"), "w", encoding="utf-8") as fh:
        fh.write('"use strict";\nwindow.COTTON_STATIC = true;   /* no server: everything runs in the browser */\n')
    shutil.copytree(os.path.join(SRC_STATIC, "icons"), os.path.join(OUT, "static", "icons"))
    shutil.copyfile(onnx, os.path.join(OUT, "static", "model", "best.onnx"))
    shutil.copyfile(labels, os.path.join(OUT, "static", "model", "labels.json"))
    if have_ort:
        os.makedirs(os.path.join(OUT, "static", "vendor"))
        for f in ORT_FILES:
            shutil.copyfile(os.path.join(SRC_STATIC, "vendor", f), os.path.join(OUT, "static", "vendor", f))
    # service worker and manifest live at the site root so they control the whole site
    shutil.copyfile(os.path.join(SRC_STATIC, "sw.js"), os.path.join(OUT, "sw.js"))
    shutil.copyfile(os.path.join(SRC_STATIC, "manifest.webmanifest"), os.path.join(OUT, "manifest.webmanifest"))

    with open(os.path.join(HERE, "templates", "index.html"), encoding="utf-8") as fh:
        html = fh.read().replace("{{ v }}", str(int(time.time()))).replace("{{ site_url }}", site_url())
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as fh:
        fh.write(html)
    with open(os.path.join(OUT, "README.md"), "w", encoding="utf-8") as fh:
        fh.write(SPACE_README)

    print("\nDone. The website is in the folder:\n  " + OUT)
    print("   link preview address: " + site_url())
    total = 0
    for root, _, files in os.walk(OUT):
        for f in files:
            p = os.path.join(root, f)
            sz = os.path.getsize(p)
            total += sz
            if sz > 1_000_000:
                print("   %-34s %5.1f MB" % (os.path.relpath(p, OUT), sz / 1e6))
    print("   total %.1f MB" % (total / 1e6))
    if not have_ort:
        print("   (engine is not bundled: it will be loaded from the jsDelivr CDN)")
    print("\nNext: upload everything INSIDE the site folder to a Hugging Face Space with SDK = Static (see README.md).")


if __name__ == "__main__":
    main()
