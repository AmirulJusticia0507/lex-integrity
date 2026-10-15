#!/usr/bin/env python3
"""Ambil produk hukum Jepang dari API resmi e-Gov Laws."""

import argparse
import json
import logging
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry


API_BASE = "https://laws.e-gov.go.jp/api/1"
WEB_BASE = "https://laws.e-gov.go.jp/law"
CATEGORY_NAMES = {
    "1": "Seluruh Produk Hukum Jepang",
    "2": "Konstitusi dan Undang-Undang Jepang",
    "3": "Keputusan Kabinet dan Dekret Kekaisaran Jepang",
    "4": "Peraturan Kementerian dan Peraturan Jepang",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("japan-egov")


def text_of(node, tag):
    value = node.findtext(tag, default="")
    return value.strip() if value else ""


def normalize_text(root):
    lines = []
    for value in root.itertext():
        cleaned = re.sub(r"\s+", " ", value or "").strip()
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines)


def parse_date(value):
    if not value or not re.fullmatch(r"\d{8}", value):
        return None
    return f"{value[:4]}-{value[4:6]}-{value[6:]}"


class JapanEGovScraper:
    def __init__(self, category, delay, timeout):
        self.category = category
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
            "Accept": "application/xml,text/xml;q=0.9,*/*;q=0.8",
            "User-Agent": "LexIntegrity/1.0 (public legal research; e-Gov Laws API)",
        })

    def fetch_xml(self, url):
        response = self.session.get(url, timeout=self.timeout)
        response.raise_for_status()
        root = ET.fromstring(response.content)
        code = root.findtext("./Result/Code", default="1")
        if code != "0":
            message = root.findtext("./Result/Message", default="Unknown API error")
            raise RuntimeError(f"e-Gov API error {code}: {message}")
        return root

    def list_laws(self):
        root = self.fetch_xml(f"{API_BASE}/lawlists/{self.category}")
        laws = []
        for item in root.iter("LawNameListInfo"):
            law_id = text_of(item, "LawId")
            if not law_id:
                continue
            laws.append({
                "law_id": law_id,
                "law_name": text_of(item, "LawName"),
                "law_number": text_of(item, "LawNo"),
                "promulgation_date": parse_date(text_of(item, "PromulgationDate")),
            })
        return laws

    def fetch_law_text(self, law_id):
        root = self.fetch_xml(f"{API_BASE}/lawdata/{law_id}")
        full_text = root.find("./ApplData/LawFullText")
        return normalize_text(full_text) if full_text is not None else ""

    def to_rule(self, law, content):
        law_id = law["law_id"]
        title = law["law_name"] or law["law_number"] or law_id
        return {
            "rule_code": f"JP-EGOV-{law_id}",
            "title": title,
            "regime": "Jepang",
            "category": CATEGORY_NAMES[self.category],
            "content": content or f"{law['law_number']} - {title}",
            "is_active": True,
            "publish_date": law["promulgation_date"],
            "source": "laws.e-gov.go.jp",
            "source_url": f"{WEB_BASE}/{law_id}",
            "pdf_url": None,
            "download_count": 0,
            "view_count": 0,
            "confidence_score": 1.0,
            "processed_at": datetime.now(timezone.utc).isoformat(),
            "processed_by": "scraper-japan-egov-v1",
            "processing_method": "official-api-xml",
            "source_metadata": {
                "country": "Japan",
                "law_id": law_id,
                "law_number": law["law_number"],
                "api_url": f"{API_BASE}/lawdata/{law_id}",
                "api_category": self.category,
                "language": "ja",
                "full_text_fetched": bool(content),
            },
        }

    def scrape(self, limit=None, metadata_only=False, existing=None):
        laws = self.list_laws()
        if limit:
            laws = laws[:limit]
        logger.info("e-Gov category %s: %s laws", self.category, len(laws))

        results = dict(existing or {})
        total = len(laws)
        for index, law in enumerate(laws, start=1):
            code = f"JP-EGOV-{law['law_id']}"
            metadata = results.get(code, {}).get("source_metadata", {})
            if code in results and (metadata_only or metadata.get("full_text_fetched") is True):
                logger.info("[%s/%s] skip %s", index, total, code)
                continue

            content = ""
            if not metadata_only:
                try:
                    content = self.fetch_law_text(law["law_id"])
                except Exception as error:
                    logger.error("[%s/%s] gagal mengambil %s: %s", index, total, code, error)
                    continue
                time.sleep(self.delay)

            results[code] = self.to_rule(law, content)
            logger.info("[%s/%s] %s - %s", index, total, code, law["law_name"])
        return list(results.values())


def load_existing(path):
    if not path.exists():
        return {}
    items = json.loads(path.read_text(encoding="utf-8"))
    return {item["rule_code"]: item for item in items if item.get("rule_code")}


def main():
    parser = argparse.ArgumentParser(description="Scraper API resmi e-Gov Laws Jepang")
    parser.add_argument("--category", choices=CATEGORY_NAMES, default="2")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--delay", type=float, default=0.25)
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("--metadata-only", action="store_true")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--output-json", default="scripts/scraper/japan_egov_rules.json")
    args = parser.parse_args()

    output = Path(args.output_json)
    existing = load_existing(output) if args.resume else {}
    scraper = JapanEGovScraper(args.category, max(args.delay, 0), args.timeout)
    rows = scraper.scrape(args.limit, args.metadata_only, existing)
    rows.sort(key=lambda item: item["rule_code"])
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    logger.info("Tersimpan %s produk hukum ke %s", len(rows), output)


if __name__ == "__main__":
    main()
