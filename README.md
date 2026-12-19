# Cotton Leaf Check

Phone-friendly web app (installable, works offline). A farmer takes a photo, picks one from the gallery, or points
the live camera at a cotton leaf and gets:

- the disease (blight, leaf curl, grey mildew, leaf spot, wilt) or **healthy**, with a confidence %
- a spectrum (JET colour map) image and a detection image with boxes, with the result written on them
- the **real place and temperature of the photo**, not of the server or the laptop
- the result **read aloud** (Hindi, Marathi, English) and a **Share** button (picture card for WhatsApp)
- a **"this does not look like a cotton leaf"** check, with the reasons (too dark, blurry, no leaf colour, too far...)
- **live camera detection**: boxes appear on the leaf while the camera is on
- **offline mode**: the model runs inside the phone's browser, no internet needed after a one-time download

**Live demo:** https://himanshu-5643-cotton-leaf-detection.static.hf.space/

Model: YOLOv8n (`best.pt`), 6 classes: blight, curl, grey mildew, healthy, leaf spot, wilt.
Trained with `train.py` on the Roboflow cotton disease dataset (CC BY 4.0, 1,856 images, see `data.yaml`):
precision 0.746, recall 0.684, mAP@0.5 0.723, mAP@0.5:0.95 0.619.

## Run it (Windows, easiest)

Right-click the ZIP -> Extract All, open the new folder, double-click `start_app.bat`.
The browser opens by itself. First run needs internet (it installs missing packages and prepares the
on-phone model, about a minute).

## Run it (any OS)

```
pip install -r requirements.txt
python app.py            # put best.pt next to app.py (or set MODEL_PATH)
```
Open http://localhost:5000

## Files

| File | What it is |
|------|-----------|
| `app.py` | server: `/predict` (photo result), `/detect` (live frames, fallback), `/model-status` |
| `geo_utils.py` | place + temperature of the photo (EXIF GPS, device GPS, map link, typed place) |
| `make_static_site.py` | builds the free serverless website into `site/` |
| `static/geo.js` | place + temperature in the browser (used by the static site and as the offline/fallback path) |
| `export_onnx.py` | turns `best.pt` into `static/model/best.onnx` for the in-browser model (runs automatically) |
| `download_ort.py` | optional: saves the in-browser engine into `static/vendor/` so no CDN is needed |
| `static/detect.js` | in-browser model decoding, result rules, photo-quality checks, spectrum |
| `static/app.js`, `i18n.js`, `style.css` | interface, texts (en/hi/mr), design |
| `static/sw.js`, `manifest.webmanifest` | installable app + offline |

## Free hosting with no server (Static site)

`make_static_site.bat` (or `python make_static_site.py`) builds a folder `site/` that contains the whole app as plain files.
Everything then runs inside the visitor's browser: the model (ONNX), the photo checks, and the place + temperature
lookup (photo GPS read in the browser, place name from OpenStreetMap Nominatim, temperature from Open-Meteo).
No Python and no server is needed, so it can be hosted for free (Hugging Face **Static** Space, GitHub Pages,
Cloudflare Pages, Netlify). Photos never leave the visitor's device.

Differences from the server version: short `maps.app.goo.gl` links cannot be opened from a browser (full links, `lat, lon`
and typed place names work); the first visit downloads about 25 MB (model + engine); old phones without WebAssembly cannot run it.
Prepare once: run `start_app.bat` (creates `static/model/best.onnx`), then `make_static_site.bat`.
Upload everything INSIDE `site/` to a new Hugging Face Space with SDK = Static.

## How the location is found (in this order)

| # | Source | When it works |
|---|--------|---------------|
| 1 | Device GPS at the moment of **Take photo** / live capture | needs an **HTTPS** link (or localhost) and the "Allow location" tap |
| 2 | GPS stored inside the photo (EXIF) | original camera files; WhatsApp "Document" send, Drive, USB, Telegram "File" |
| 3 | Google Maps / WhatsApp "Share location" link, or `lat, lon` | photo received without GPS |
| 4 | Town / village name typed in | last resort, approximate |
| 5 | "Photo was taken here" button | the user says the photo was taken where the device is now |
| - | none of the above | shows **Unknown**; it never guesses |

WhatsApp (normal send) and Google Images remove the GPS from photos, so no program can read it back.

## Result rules

- Any disease detected -> "Disease found" (even if a "healthy" box is also present).
- Only healthy detected -> "Leaf looks healthy" with its confidence.
- Nothing detected -> "Could not identify" (it does **not** say healthy).
- Nothing detected and almost no green/yellow leaf colour in the photo -> "does not look like a cotton leaf".
- Top confidence below 50% -> asks for a clearer photo.
- The app gives no treatment or dosage advice; it tells the user to confirm with an expert / KVK.

The "not a leaf" check uses colour and photo-quality rules, not a trained classifier, so it can be fooled
(for example by a green object). To make it really reliable, add photos of non-cotton things as extra
training images.

## Offline mode and live camera

- **Live camera** runs the model inside the phone (fast). If that is not possible it falls back to sending small
  frames to the server (about 1 per second).
- **Offline**: on the home screen tap "Download for offline use" once (about 25 MB). After that the app opens
  and checks leaves without internet. Place name and temperature need internet, so offline results show the
  device coordinates only.
- The engine (ONNX Runtime Web) is loaded from the jsDelivr CDN unless `python download_ort.py` was run.

## Phone use needs HTTPS

Browsers only give GPS and camera to HTTPS pages (or localhost). Use a hosted link (Hugging Face Spaces, Render)
or, for a quick demo, `cloudflared tunnel --url http://localhost:5000`.

## Settings (environment variables)

`MODEL_PATH` (default `best.pt`), `CONF` (default `0.25`), `PORT` (default `5000`), `NO_BROWSER=1` (do not open
the browser), `NO_EXPORT=1` (skip creating the on-phone model).

## Privacy

Photos and locations are processed in memory and are not saved.

## Licence note

Ultralytics YOLOv8 is AGPL-3.0. A public deployment must publish its source code (a public GitHub repo is fine).
If the company wants a closed-source product, an Ultralytics enterprise licence is needed.
Dataset: Roboflow "cotton-disease-detection" v1, CC BY 4.0 (keep the credit).
Disease names in Hindi and Marathi should be checked by a local agriculture expert / KVK.


## Training

`train.py` shows the settings used for `best.pt` (10 epochs, batch 16, image size 640). The dataset is not stored in this
repository; download it from the Roboflow link in `data.yaml`.

## Credits and licence

Built with Ultralytics YOLOv8 (AGPL-3.0), ONNX Runtime Web, OpenStreetMap Nominatim and Open-Meteo.
Dataset: Roboflow Universe cotton disease detection, CC BY 4.0. This project is released under AGPL-3.0.
