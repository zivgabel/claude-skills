#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
בונה את קובץ הנתונים של האפליקציה מתוך מאגר "חופים ותחנות הצלה" של משרד הפנים
שמתפרסם ב-data.gov.il (dataset: beach).

המאגר מכיל שורה לכל תחנת הצלה / קטע חוף, כולל שתי נקודות ציון ברשת ישראל החדשה
(ITM, EPSG:2039) שמסמנות את קצות קטע החוף. מיקום התחנה מחושב כאמצע הקטע.

שימוש:
    pip install pyproj requests
    python3 scripts/build_data.py            # מוריד מהאינטרנט
    python3 scripts/build_data.py --offline  # משתמש ב-data/source_raw.json שכבר הורד

הפלט: data/stations.json
"""

import argparse
import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timezone

RESOURCE_ID = "48cbb4b2-4492-4a33-93f9-b615e37d8eb5"
DATASET_URL = "https://data.gov.il/dataset/beach"
API_URL = "https://data.gov.il/api/3/action/datastore_search"

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_PATH = os.path.join(ROOT, "data", "source_raw.json")
OUT_PATH = os.path.join(ROOT, "data", "stations.json")

# גבול ההפרדה בין ציר מזרח (X) לציר צפון (Y) ברשת ישראל החדשה.
# ערכי X בישראל נעים בערך בין 120,000 ל-320,000 וערכי Y בין 380,000 ל-800,000,
# ולכן אפשר לזהות איזה ערך הוא מה — נחוץ כי בחלק מהשורות במאגר הסדר הפוך.
ITM_AXIS_SPLIT = 350000

STATUS_MAP = {
    "מוכרז לרחצה": "declared",
    "אסור לרחצה": "forbidden",
    "נטול מעמד": "unregulated",
}

SEA_MAP = {
    "התיכון": "med",
    "כינרת": "kinneret",
    "מלח": "deadsea",
    "סוף": "redsea",
    "נהר הירדן": "jordan",
}

DISTRICT_MAP = {
    "צפון": "north",
    "חיפה": "haifa",
    "מרכז": "center",
    "תל-אביב": "telaviv",
    "דרום": "south",
}


def fetch_records():
    import requests

    records, offset = [], 0
    while True:
        resp = requests.get(
            API_URL,
            params={"resource_id": RESOURCE_ID, "limit": 1000, "offset": offset},
            timeout=60,
        )
        resp.raise_for_status()
        result = resp.json()["result"]
        batch = result["records"]
        records.extend(batch)
        offset += len(batch)
        if not batch or offset >= result["total"]:
            break
    return records


def split_axes(a, b):
    """מחזיר (מזרח, צפון) בלי תלות בסדר העמודות בשורה."""
    vals = [v for v in (a, b) if isinstance(v, (int, float))]
    if len(vals) != 2:
        return None
    east = [v for v in vals if v < ITM_AXIS_SPLIT]
    north = [v for v in vals if v >= ITM_AXIS_SPLIT]
    if len(east) != 1 or len(north) != 1:
        return None
    return east[0], north[0]


_NIQQUD = re.compile(r"[֑-ׇ]")
_PUNCT = re.compile(r"[\"'׳״`\-–—־.,()\[\]/\\]+")


def normalize(text):
    """נרמול לחיפוש: בלי ניקוד, בלי גרשיים/מקפים, רווח יחיד."""
    text = unicodedata.normalize("NFKD", str(text or ""))
    text = _NIQQUD.sub("", text)
    text = _PUNCT.sub(" ", text)
    return re.sub(r"\s+", " ", text).strip().lower()


def clean(text):
    return re.sub(r"\s+", " ", str(text or "")).strip()


def build(records):
    from pyproj import Transformer

    to_wgs84 = Transformer.from_crs("EPSG:2039", "EPSG:4326", always_xy=True)

    stations, skipped = [], []
    for rec in records:
        p1 = split_axes(rec.get("נ.צ 1 אורך"), rec.get("נ.צ 1 רוחב"))
        p2 = split_axes(rec.get("נ.צ 2 אורך"), rec.get("נ.צ 2 רוחב"))
        if not p1 or not p2:
            skipped.append(rec.get("_id"))
            continue

        east, north = (p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2
        lon, lat = to_wgs84.transform(east, north)

        name = clean(rec.get("שם תחנת הצלה")) or clean(rec.get("שם החוף"))
        beach = clean(rec.get("שם החוף"))
        city = clean(rec.get("ישוב"))
        muni = clean(rec.get("גוף מוניציפלי"))
        district = clean(rec.get("מחוז"))
        sea = clean(rec.get("ים"))
        status = clean(rec.get("סוג חוף"))

        # מפתח החיפוש: כל מה שכונן עשוי להקליד — שם התחנה, החוף, הישוב,
        # הרשות, המחוז וגם שם הים (כדי ש"כינרת" או "מלח" יחזירו תוצאות).
        haystack = " ".join(dict.fromkeys([name, beach, city, muni, district, sea]))

        stations.append(
            {
                "id": "s%s" % rec["_id"],
                "name": name,
                "beach": beach,
                "city": city,
                "muni": muni,
                "district": district,
                "districtKey": DISTRICT_MAP.get(district, "other"),
                "sea": sea,
                "seaKey": SEA_MAP.get(sea, "other"),
                "status": status,
                "statusKey": STATUS_MAP.get(status, "unregulated"),
                "declaredType": clean(rec.get("סוג חוף מוכרז")),
                "operator": clean(rec.get("החוף מופעל על ידי")),
                "lengthM": rec.get("אורך החוף (מטר)"),
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "itm": [round(east), round(north)],
                # קצות קטע החוף שהתחנה אחראית עליו (ITM)
                "seg": [[round(p1[0]), round(p1[1])], [round(p2[0]), round(p2[1])]],
                "q": normalize(haystack),
            }
        )

    # במקור יש שורות כפולות (אותה תחנה, אותו מיקום, לעיתים עם סדר צירים הפוך).
    # שומרים מופע אחד לכל צירוף רשות + שם + מיקום מעוגל.
    seen, unique, duplicates = set(), [], 0
    for s in stations:
        key = (s["muni"], s["name"], round(s["lat"], 4), round(s["lon"], 4))
        if key in seen:
            duplicates += 1
            continue
        seen.add(key)
        unique.append(s)

    if duplicates:
        print("אוחדו %d שורות כפולות" % duplicates, file=sys.stderr)

    unique.sort(key=lambda s: (s["districtKey"], s["muni"], s["name"]))
    return unique, skipped


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true", help="השתמש בקובץ הגולמי השמור")
    args = parser.parse_args()

    if args.offline:
        with open(RAW_PATH, encoding="utf-8") as fh:
            records = json.load(fh)
    else:
        records = fetch_records()
        with open(RAW_PATH, "w", encoding="utf-8") as fh:
            json.dump(records, fh, ensure_ascii=False, indent=1)

    stations, skipped = build(records)
    if skipped:
        print("דולגו %d שורות ללא נ.צ תקין: %s" % (len(skipped), skipped), file=sys.stderr)

    payload = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "source": {
            "name": 'משרד הפנים — מאגר "חופים ותחנות הצלה"',
            "url": DATASET_URL,
            "resourceId": RESOURCE_ID,
        },
        "count": len(stations),
        "stations": stations,
    }
    with open(OUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))

    print("נכתבו %d תחנות אל %s" % (len(stations), OUT_PATH))


if __name__ == "__main__":
    main()
