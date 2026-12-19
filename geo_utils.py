"""
geo_utils.py - real location + temperature for a leaf photo.

Where the photo was taken is decided in this order (the SERVER's own location is never used):
  1. live_coords  : GPS sent by the phone browser at the moment of a live capture
  2. image EXIF   : GPS stored inside the photo file (original camera photos)
  3. maps_link    : Google Maps / WhatsApp "Share location" link, or typed "lat, lon"
  4. manual_place : city / village name typed by the user
  5. use_ip=True  : approximate location of THIS computer (desktop script only)
Otherwise the result says "Unknown" - it never invents a location.

Free sources, no API key: OpenStreetMap Nominatim (place names), Open-Meteo (temperature).
"""
import re
from datetime import datetime, timedelta
from functools import lru_cache
from urllib.parse import unquote, urlparse

import requests
from PIL import Image

HEADERS = {"User-Agent": "cotton-leaf-disease-detector/2.0 (student project)"}
TIMEOUT = 10
SHORT_LINK_HOSTS = {"maps.app.goo.gl", "goo.gl", "g.co"}


# ---------------------------------------------------------------- EXIF ----
def _to_deg(value, ref):
    d, m, s = (float(x) for x in value)
    deg = d + m / 60.0 + s / 3600.0
    return -deg if ref in ("S", "W") else deg


def read_exif_gps_time(src):
    """src = file path or file-like. Return (lat, lon, datetime_or_None); lat/lon None if no GPS."""
    lat = lon = None
    taken = None
    try:
        exif = Image.open(src).getexif()
    except Exception:
        return None, None, None

    gps = exif.get_ifd(0x8825)  # GPSInfo
    if gps and 2 in gps and 4 in gps:
        try:
            lat = _to_deg(gps[2], gps.get(1, "N"))
            lon = _to_deg(gps[4], gps.get(3, "E"))
            if not _valid(lat, lon) or (lat == 0 and lon == 0):
                lat = lon = None
        except Exception:
            lat = lon = None

    sub = exif.get_ifd(0x8769)  # Exif sub-IFD
    raw = sub.get(36867) or sub.get(36868) or exif.get(306)  # DateTimeOriginal / Digitized / DateTime
    if raw:
        try:
            taken = datetime.strptime(str(raw).strip(), "%Y:%m:%d %H:%M:%S")
        except ValueError:
            taken = None
    return lat, lon, taken


# ---------------------------------------------------------- Maps links ----
def _valid(lat, lon):
    return -90 <= lat <= 90 and -180 <= lon <= 180


_NUM = r"(-?\d{1,3}\.\d+)"
_LINK_PATTERNS = [
    rf"@{_NUM},{_NUM}",
    rf"!3d{_NUM}!4d{_NUM}",
    rf"[?&](?:q|ll|query|destination|center)={_NUM}(?:,|%2C)\s*{_NUM}",
    rf"geo:{_NUM},{_NUM}",
    rf"^\s*{_NUM}\s*[, ]\s*{_NUM}\s*$",  # plain "21.1458, 79.0882"
]


def _coords_from_text(text):
    text = unquote(text or "")
    for pat in _LINK_PATTERNS:
        m = re.search(pat, text)
        if m:
            lat, lon = float(m.group(1)), float(m.group(2))
            if _valid(lat, lon):
                return lat, lon
    return None


def parse_maps_link(text):
    """Google Maps link / WhatsApp location link / 'lat, lon' -> (lat, lon) or None."""
    text = (text or "").strip()[:500]
    found = _coords_from_text(text)
    if found:
        return found
    # short links (maps.app.goo.gl/...) only reveal coordinates after a redirect
    try:
        host = urlparse(text).hostname or ""
    except ValueError:
        return None
    if host in SHORT_LINK_HOSTS:
        try:
            r = requests.get(text, headers=HEADERS, timeout=TIMEOUT, stream=True, allow_redirects=True)
            final = r.url
            r.close()
            return _coords_from_text(final)
        except Exception:
            return None
    return None


# ----------------------------------------------------------- Geocoding ----
def _pick_city(addr, fallback=None):
    return (addr.get("city") or addr.get("town") or addr.get("village")
            or addr.get("county") or addr.get("state_district") or fallback)


@lru_cache(maxsize=256)
def reverse_geocode(lat, lon):
    """(lat, lon) -> (city, state) or (None, None)."""
    try:
        r = requests.get(
            "https://nominatim.openstreetmap.org/reverse",
            params={"lat": round(lat, 5), "lon": round(lon, 5), "format": "jsonv2", "zoom": 10, "addressdetails": 1},
            headers=HEADERS, timeout=TIMEOUT,
        )
        addr = r.json().get("address", {})
        return _pick_city(addr), addr.get("state")
    except Exception:
        return None, None


@lru_cache(maxsize=256)
def geocode_place(name):
    """'Nagpur' -> (lat, lon, city, state) or None. Searches India first."""
    for extra in ({"countrycodes": "in"}, {}):
        try:
            r = requests.get(
                "https://nominatim.openstreetmap.org/search",
                params={"q": name, "format": "jsonv2", "limit": 1, "addressdetails": 1, **extra},
                headers=HEADERS, timeout=TIMEOUT,
            )
            hit = r.json()[0]
            addr = hit.get("address", {})
            return float(hit["lat"]), float(hit["lon"]), _pick_city(addr, name.title()), addr.get("state")
        except Exception:
            continue
    return None


def ip_location():
    """Approximate (lat, lon, city, state) of this computer from its IP, or None."""
    try:
        d = requests.get("https://ipinfo.io/json", timeout=TIMEOUT).json()
        lat, lon = (float(x) for x in d["loc"].split(","))
        return lat, lon, d.get("city"), d.get("region")
    except Exception:
        return None


# ---------------------------------------------------------- Temperature ----
def get_temperature(lat, lon, when=None):
    """Air temperature (deg C) at that place and time. None if unavailable. when=None -> now."""
    try:
        now = datetime.now()
        if when is None or when > now or (now - when) < timedelta(minutes=45):
            r = requests.get(
                "https://api.open-meteo.com/v1/forecast",
                params={"latitude": lat, "longitude": lon, "current": "temperature_2m", "timezone": "auto"},
                timeout=TIMEOUT,
            )
            return r.json()["current"]["temperature_2m"]

        day = when.strftime("%Y-%m-%d")
        url = ("https://api.open-meteo.com/v1/forecast" if (now - when) < timedelta(days=80)
               else "https://archive-api.open-meteo.com/v1/archive")
        h = requests.get(
            url,
            params={"latitude": lat, "longitude": lon, "hourly": "temperature_2m", "timezone": "auto",
                    "start_date": day, "end_date": day},
            timeout=TIMEOUT,
        ).json()["hourly"]

        # hourly times are in the location's local time, same as the camera's EXIF time
        target = when.replace(minute=0, second=0, microsecond=0)
        if when.minute >= 30:
            target += timedelta(hours=1)
        key = target.strftime("%Y-%m-%dT%H:00")
        if key not in h["time"]:  # rounded into the next day
            key = when.strftime("%Y-%m-%dT%H:00")
        return h["temperature_2m"][h["time"].index(key)]
    except Exception:
        return None


# ------------------------------------------------------------ Main API ----
def resolve_location_temp(image_path=None, live_coords=None, live_time=None,
                          manual_place=None, maps_link=None, use_ip=False, live_is_capture=True):
    """image_path may be a path or a file-like object (EXIF is read from it).
    live_is_capture=False means the coords are the device's position now, but the photo may be older."""
    lat = lon = taken = city = state = None
    source = None
    problem = None  # why a user-given location could not be used

    exif_lat = exif_lon = exif_time = None
    if image_path is not None:
        exif_lat, exif_lon, exif_time = read_exif_gps_time(image_path)

    if live_coords and _valid(*live_coords):
        lat, lon = live_coords
        taken = live_time  # None -> "now"
        source = "live GPS"
    elif exif_lat is not None:
        lat, lon, taken = exif_lat, exif_lon, exif_time
        source = "image GPS"
    else:
        if maps_link and maps_link.strip():
            c = parse_maps_link(maps_link)
            if c:
                lat, lon = c
                taken = exif_time
                source = "map link"
            else:
                problem = "link"
        if lat is None and manual_place and manual_place.strip():
            g = geocode_place(manual_place.strip()[:100])
            if g:
                lat, lon, city, state = g
                taken = exif_time  # None -> current temperature
                source = "entered place"
                problem = None
            else:
                problem = "place"
        if lat is None and use_ip:
            g = ip_location()
            if g:
                lat, lon, city, state = g
                source = "approx"

    if lat is None or lon is None:
        return {"lat": None, "lon": None, "city": None, "state": None, "place": None, "temp": None,
                "temp_is_now": False, "source": None, "problem": problem,
                "label": "Loc: Unknown (no GPS in image) | Temp: N/A"}

    if city is None:
        city, state = reverse_geocode(round(lat, 5), round(lon, 5))
    temp = get_temperature(lat, lon, taken)

    place = ", ".join(p for p in (city, state) if p) or f"{lat:.4f}, {lon:.4f}"
    tag = {"entered place": " (entered)", "approx": " (approx)"}.get(source, "")
    temp_is_now = taken is None and not (source == "live GPS" and live_is_capture)
    temp_txt = f"{temp:.1f} C" if temp is not None else "N/A"
    if temp is not None and temp_is_now:
        temp_txt += " (now)"
    return {"lat": lat, "lon": lon, "city": city, "state": state, "place": place, "temp": temp,
            "temp_is_now": temp_is_now and temp is not None, "taken": taken, "source": source,
            "problem": None, "label": f"Loc: {place}{tag} | Temp: {temp_txt}"}


if __name__ == "__main__":
    import sys
    print(resolve_location_temp(sys.argv[1] if len(sys.argv) > 1 else None))
