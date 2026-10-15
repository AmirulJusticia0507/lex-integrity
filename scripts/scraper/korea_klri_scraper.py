#!/usr/bin/env python3
"""Ambil produk hukum Korea Selatan dari terjemahan Inggris resmi KLRI.

Sumber: Statutes of the Republic of Korea (elaw.klri.re.kr, milik
Korea Legislation Research Institute, lembaga pemerintah Korea).
Tidak butuh API key — daftar via endpoint JSON jqGrid publik +
teks lengkap via lawViewContent.do.

Contoh:
  python scripts/scraper/korea_klri_scraper.py --limit 20
  python scripts/scraper/korea_klri_scraper.py --delay 0.5 --resume
"""

import argparse
import json
import logging
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry


BASE = "https://elaw.klri.re.kr"
LIST_URL = f"{BASE}/eng_service/lawTotalSearchList/jqGridCurrent.do"
CONTENT_URL = f"{BASE}/eng_service/lawViewContent.do"
WEB_URL = f"{BASE}/eng_service/lawView.do"

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("korea-klri")


def parse_date(value):
    """Normalisasi 'YYYY-MM-DD' / 'YYYYMMDD' -> 'YYYY-MM-DD'."""
    if not value:
        return None
    value = str(value).strip()
    m = re.fullmatch(r"(\d{4})-?(\d{2})-?(\d{2})", value)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    return None


class KoreaKlriScraper:
    def __init__(self, delay, timeout):
        self.delay = delay
        self.timeout = timeout
        self.session = requests.Session()
        retry = Retry(
            total=5,
            backoff_factor=1,
            status_forcelist=(429, 500, 502, 503, 504),
            allowed_methods=("GET",),
        )
        self.session.mount("https://", HTTPAdapter(max_retries=retry))
        self.session.headers.update({
            "Accept": "application/json, text/html;q=0.9, */*;q=0.8",
            "User-Agent": "LexIntegrity/1.0 (public legal research; KLRI statutes)",
        })

    def list_laws(self, limit=None):
        """Enumerasi seluruh current laws via endpoint JSON jqGrid.

        Respons berupa list polos (tanpa total/records); ukuran halaman
        dikendalikan param listCnt, paginasi via param page.
        """
        laws = []
        seen = set()
        page = 1
        per_page = 100
        prev_count = -1
        while True:
            resp = self.session.get(LIST_URL, params={
                "listCnt": per_page,
                "currentYn": "Y",
                "searchType1": "english",
                "totalSearchValue": "",
                "page": page,
                "rows": per_page,
                "sidx": "lawnameEnglish",
                "sord": "asc",
            }, timeout=self.timeout)
            resp.raise_for_status()
            data = resp.json()
            rows = data if isinstance(data, list) else data.get("rows", []) or []
            if page == 1:
                logger.info("KLRI halaman 1: %s baris", len(rows))
            elif page % 5 == 0 or len(rows) < per_page:
                logger.info("KLRI halaman %s: %s baris (total sementara %s)", page, len(rows), len(laws))
            if not rows:
                break
            for row in rows:
                hseq = str(row.get("historySeq", "")).strip()
                if not hseq or hseq in seen:
                    continue
                seen.add(hseq)
                laws.append({
                    "hseq": hseq,
                    "law_name": (row.get("lawnameEnglish") or "").strip(),
                    "law_name_ko": re.sub(r"<[^>]+>", "", row.get("lawnameHangul") or "").strip(),
                    "promulgation_date": parse_date(row.get("pdate")),
                    "promulgation_no": str(row.get("pno", "") or "").strip(),
                    "enforcement_date": parse_date(row.get("edate")),
                    "revision": (row.get("divn") or "").strip(),
                    "ministry": (row.get("soganName") or "").strip(),
                })
                if limit and len(laws) >= limit:
                    return laws
            if len(rows) < per_page:
                break
            if len(laws) == prev_count:
                # Server mengulang halaman (paginasi wrap-around) -> selesai
                logger.info("KLRI halaman %s tidak menambah data baru, stop.", page)
                break
            prev_count = len(laws)
            page += 1
            time.sleep(self.delay)
        return laws

    def fetch_law_text(self, hseq):
        resp = self.session.get(CONTENT_URL, params={"hseq": hseq},
                                timeout=self.timeout)
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        content = soup.select_one("#lawcontent")
        if not content:
            return "", ""
        title = content.select_one(".lawname")
        title = title.get_text(" ", strip=True) if title else ""
        # Buang judul + info histori dari teks isi agar tidak duplikat
        for tag in content.select(".lawname, .history_title"):
            tag.decompose()
        text = content.get_text("\n", strip=True)
        text = re.sub(r"[ \t]+", " ", text)
        text = re.sub(r"\n{3,}", "\n\n", text).strip()
        history = ""
        hist_tag = soup.select_one(".cur_history")
        if hist_tag:
            history = hist_tag.get_text(" ", strip=True)
        return title, f"{history}\n\n{text}".strip() if history else text

    def to_rule(self, law, eng_title, content):
        hseq = law["hseq"]
        title = eng_title or law["law_name"] or f"KR law {hseq}"
        return {
            "rule_code": f"KR-KLRI-{hseq}",
            "title": title,
            "regime": "Korea Selatan",
            "category": "Produk Hukum Korea Selatan",
            "content": content or title,
            "is_active": True,
            "publish_date": law["promulgation_date"],
            "source": "elaw.klri.re.kr",
            "source_url": f"{WEB_URL}?hseq={hseq}&lang=ENG",
            "pdf_url": None,
            "download_count": 0,
            "view_count": 0,
            "confidence_score": 1.0,
            "processed_at": datetime.now(timezone.utc).isoformat(),
            "processed_by": "scraper-korea-klri-v1",
            "processing_method": "klri-eng-html",
            "source_metadata": {
                "country": "South Korea",
                "hseq": hseq,
                "law_name_ko": law.get("law_name_ko", ""),
                "promulgation_no": law["promulgation_no"],
                "enforcement_date": law["enforcement_date"],
                "revision": law["revision"],
                "ministry": law["ministry"],
                "language": "en",
                "translator": "KLRI (reference translation, not legally effective)",
                "full_text_fetched": bool(content),
            },
        }

    def scrape(self, limit=None, metadata_only=False, existing=None):
        laws = self.list_laws(limit=None if metadata_only else limit)
        logger.info("Daftar KLRI: %s hukum", len(laws))
        if metadata_only:
            laws = laws[:limit] if limit else laws

        results = dict(existing or {})
        total = len(laws)
        for index, law in enumerate(laws, start=1):
            code = f"KR-KLRI-{law['hseq']}"
            metadata = results.get(code, {}).get("source_metadata", {})
            if code in results and (metadata_only or metadata.get("full_text_fetched") is True):
                logger.info("[%s/%s] skip %s", index, total, code)
                continue

            eng_title, content = "", ""
            if not metadata_only:
                try:
                    eng_title, content = self.fetch_law_text(law["hseq"])
                except Exception as error:
                    logger.error("[%s/%s] gagal mengambil %s: %s", index, total, code, error)
                    continue
                time.sleep(self.delay)

            results[code] = self.to_rule(law, eng_title, content)
            logger.info("[%s/%s] %s - %s", index, total, code, law["law_name"][:80])
        return list(results.values())


def load_existing(path):
    if not path.exists():
        return {}
    items = json.loads(path.read_text(encoding="utf-8"))
    return {item["rule_code"]: item for item in items if item.get("rule_code")}


def main():
    parser = argparse.ArgumentParser(description="Scraper terjemahan Inggris UU Korea (KLRI)")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--delay", type=float, default=0.5)
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("--metadata-only", action="store_true")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--output-json", default="scripts/scraper/korea_klri_rules.json")
    args = parser.parse_args()

    output = Path(args.output_json)
    existing = load_existing(output) if args.resume else {}
    scraper = KoreaKlriScraper(max(args.delay, 0), args.timeout)
    rows = scraper.scrape(args.limit, args.metadata_only, existing)
    rows.sort(key=lambda item: item["rule_code"])
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    logger.info("Tersimpan %s produk hukum ke %s", len(rows), output)


if __name__ == "__main__":
    main()
