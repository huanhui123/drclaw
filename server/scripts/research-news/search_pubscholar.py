#!/usr/bin/env python3
"""
PubScholar (公益学术平台, CAS) research news source.

Queries the PubScholar article search API with each research keyword, keeps
the most recent results, and scores them with the shared research-news
scoring utilities:

    python search_pubscholar.py --config research_interests_pubscholar.json \
        --output news-results-pubscholar.json --top-n 10

The public API signs each request with a SHA-1 signature over the sorted
(secret, timestamp, nonce) tuple and is aggressively rate-limited (error code
A0500). Requests are therefore spaced out and the whole search stops on the
first rate-limit response, returning whatever was already collected.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import logging
import math
import os
import random
import re
import ssl
import string
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from typing import Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scoring_utils import (  # noqa: E402
    SCORE_MAX,
    calculate_quality_score,
    calculate_recency_score,
    calculate_recommendation_score,
    calculate_relevance_score,
)

try:
    import certifi

    CERTIFI_CA_BUNDLE = certifi.where()
except ImportError:
    CERTIFI_CA_BUNDLE = None

BASE_URL = "https://pubscholar.cn"
ARTICLES_URL = f"{BASE_URL}/hky/open/resources/api/v1/articles"

# Reverse-engineered public web client signature (see l0o0/jasminum).
SIGNATURE_SECRET = "6m6pingbinwaktg227gngifoocrfbo95"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) "
    "Gecko/20100101 Firefox/147.0"
)

DEFAULT_QUERIES = ["大模型", "LLM", "机器学习"]
POPULARITY_FULL_VIEWS = 500
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")
DATE_RE = re.compile(r"(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?")


class RateLimited(Exception):
    """PubScholar returned A0500 / HTTP 429."""


def clean_text(value) -> str:
    if value is None:
        return ""
    text = html.unescape(TAG_RE.sub(" ", str(value)))
    return WS_RE.sub(" ", text).strip()


def build_ssl_context() -> ssl.SSLContext:
    if CERTIFI_CA_BUNDLE and os.path.exists(CERTIFI_CA_BUNDLE):
        return ssl.create_default_context(cafile=CERTIFI_CA_BUNDLE)
    return ssl.create_default_context()


def random_token(length: int) -> str:
    chars = string.ascii_uppercase + string.digits
    return "".join(random.choices(chars, k=length))


def random_hex(length: int) -> str:
    return "".join(random.choices("0123456789abcdef", k=length))


def build_headers() -> Tuple[Dict[str, str], str]:
    timestamp = str(int(time.time() * 1000))
    nonce = random_token(6)
    signature = hashlib.sha1(
        "".join(sorted([SIGNATURE_SECRET, timestamp, nonce])).encode("utf-8")
    ).hexdigest()
    xsrf_token = random_hex(32)
    fingerprint = random_hex(32)
    headers = {
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Content-Type": "application/json;charset=UTF-8",
        "Cookie": f"XSRF-TOKEN={xsrf_token}",
        "Origin": BASE_URL,
        "Referer": f"{BASE_URL}/explore",
        "User-Agent": USER_AGENT,
        "nonce": nonce,
        "signature": signature,
        "timestamp": timestamp,
        "x-finger": fingerprint,
        "x-xsrf-token": xsrf_token,
    }
    return headers, fingerprint


def request_articles(
    query: str,
    page: int = 1,
    size: int = 20,
    timeout: int = 25,
) -> List[Dict]:
    headers, fingerprint = build_headers()
    payload = {
        "page": page,
        "size": size,
        "order_field": "date",
        "order_direction": "desc",
        "user_id": fingerprint,
        "lang": "zh",
        "query": query,
    }
    request = urllib.request.Request(
        ARTICLES_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    # PubScholar is a domestic site and must go direct. urllib reads
    # HTTP(S)_PROXY from the environment by default, and that proxy is meant
    # only for overseas WebFetch/WebSearch traffic; routing this API through
    # it gets the connection dropped remotely.
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=build_ssl_context()),
    )
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            raise RateLimited("HTTP 429") from exc
        raise RuntimeError(f"HTTP {exc.code}") from exc

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError("non-JSON response (anti-bot block?)") from exc

    if data.get("error"):
        code = str(data.get("error_code") or "")
        message = str(data.get("error_message") or "")
        if code == "A0500" or "frequency" in message.lower():
            raise RateLimited(f"{code} {message}".strip())
        raise RuntimeError(f"{code} {message}".strip())

    content = data.get("content")
    return content if isinstance(content, list) else []


def to_int(value, fallback: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def parse_date(raw) -> Tuple[str, Optional[datetime], Optional[int], Optional[int], Optional[int]]:
    text = str(raw or "").strip()
    match = DATE_RE.search(text)
    if not match:
        return text, None, None, None, None
    year = int(match.group(1))
    month = int(match.group(2)) if match.group(2) else None
    day = int(match.group(3)) if match.group(3) else None
    dt = None
    try:
        if day:
            dt = datetime(year, month or 1, day)
        elif month:
            dt = datetime(year, month, 15)
    except ValueError:
        dt = None
    return text, dt, year, month, day


def recency_for(raw) -> Tuple[str, float]:
    published, dt, year, month, day = parse_date(raw)
    if dt is not None:
        return published, calculate_recency_score(dt)
    if year is None:
        return published, 0.0
    now_year = datetime.now().year
    if year >= now_year:
        return published, 2.5 if month else 2.0
    if year == now_year - 1:
        return published, 1.0
    return published, 0.0


def build_queries(config: Optional[Dict]) -> List[str]:
    domains = (config or {}).get("research_domains") or {}
    queries: List[str] = []
    for domain in domains.values():
        if not isinstance(domain, dict):
            continue
        for keyword in domain.get("keywords") or []:
            keyword = str(keyword).strip()
            if keyword and keyword not in queries:
                queries.append(keyword)
    if not queries:
        queries = list(DEFAULT_QUERIES)
    max_queries = max(1, min(to_int((config or {}).get("max_queries"), 3), 10))
    return queries[:max_queries]


def extract_link(article: Dict) -> Tuple[str, Optional[str]]:
    link = ""
    pdf_link = None
    links = article.get("links") or []
    for item in links:
        url = ""
        name = ""
        if isinstance(item, dict):
            url = str(item.get("url") or "").strip()
            name = str(item.get("name") or "").lower()
        elif isinstance(item, str):
            url = item.strip()
        if not url.startswith("http"):
            continue
        if not link:
            link = url
        if url.lower().endswith(".pdf") or "pdf" in name:
            pdf_link = pdf_link or url
    if not link:
        doi = clean_text(article.get("doi"))
        link = f"https://doi.org/{doi}" if doi else f"{BASE_URL}/explore"
    return link, pdf_link


def article_to_paper(article: Dict, config: Optional[Dict]) -> Dict:
    domains = (config or {}).get("research_domains") or {}
    excluded = (config or {}).get("excluded_keywords") or []

    article_id = clean_text(article.get("id")) or clean_text(article.get("doi"))
    title = clean_text(article.get("title")) or "(Untitled)"
    authors_list = article.get("author") or []
    if isinstance(authors_list, list):
        authors = ", ".join(clean_text(a) for a in authors_list if clean_text(a))
    else:
        authors = clean_text(authors_list)

    abstract = clean_text(
        article.get("abstracts")
        or article.get("abstract")
        or article.get("abstracts_abbreviation")
    )
    keywords = [clean_text(k) for k in (article.get("keywords") or []) if clean_text(k)]
    article_type = clean_text(article.get("article_type") or article.get("cn_type"))
    doi = clean_text(article.get("doi"))
    link, pdf_link = extract_link(article)

    raw_date = article.get("date") or article.get("year") or ""
    published, recency = recency_for(raw_date)

    searchable = f"{abstract} {' '.join(keywords)}".strip()

    if domains:
        relevance, matched_domain, matched_keywords = calculate_relevance_score(
            {
                "title": title,
                "summary": searchable,
                "categories": keywords + ([article_type] if article_type else []),
            },
            domains,
            excluded,
        )
        # PubScholar already matched the query across the full record; keep
        # an item even when the keyword only appears in less-indexed fields.
        if relevance == 0:
            for blocked in excluded:
                if blocked and (
                    blocked.lower() in title.lower() or blocked.lower() in searchable.lower()
                ):
                    relevance = -1
                    break
            if relevance == -1:
                return {}
            relevance = 0.5
            matched_domain = next(iter(domains.keys()))
            matched_keywords = []
    else:
        relevance = 1.5
        matched_domain = "PubScholar"
        matched_keywords = []

    views = max(
        to_int(article.get("browse_count")),
        to_int(article.get("view_count")),
        to_int(article.get("download_count")),
        to_int(article.get("cited_count")),
        to_int(article.get("cite_count")),
    )
    if views <= 0:
        popularity = 0.0
    else:
        popularity = min(
            math.log10(views + 1) / math.log10(POPULARITY_FULL_VIEWS + 1) * SCORE_MAX,
            SCORE_MAX,
        )

    quality = calculate_quality_score(searchable)
    if article_type in ("期刊论文", "会议论文", "学位论文"):
        quality = min(quality + 0.2, SCORE_MAX)
    if article.get("is_free"):
        quality = min(quality + 0.1, SCORE_MAX)

    final_score = calculate_recommendation_score(relevance, recency, popularity, quality)

    return {
        "id": article_id or f"pubscholar-{abs(hash(title))}",
        "title": title,
        "authors": authors,
        "abstract": abstract or "(no abstract)",
        "published": published,
        "categories": keywords[:5] or ([article_type] if article_type else []),
        "relevance_score": round(relevance, 2),
        "recency_score": round(recency, 2),
        "popularity_score": round(popularity, 2),
        "quality_score": round(quality, 2),
        "final_score": final_score,
        "matched_domain": matched_domain,
        "matched_keywords": matched_keywords,
        "link": link,
        "pdf_link": pdf_link,
        "source": "pubscholar",
        "doi": doi,
        "article_type": article_type,
        "views": views,
        "is_free": bool(article.get("is_free")),
    }


def fetch_all_articles(config: Optional[Dict]) -> Tuple[List[Dict], bool]:
    queries = build_queries(config)
    delay = (config or {}).get("request_delay_seconds", 1.5)
    try:
        delay = max(0.0, float(delay))
    except (TypeError, ValueError):
        delay = 1.5
    max_pages = max(1, min(to_int((config or {}).get("max_pages"), 1), 3))
    page_size = max(5, min(to_int((config or {}).get("page_size"), 20), 50))

    logger.info("[PubScholar] queries: %s", ", ".join(queries))
    articles: List[Dict] = []
    seen = set()
    calls = 0
    rate_limited = False

    for query in queries:
        for page in range(1, max_pages + 1):
            if calls > 0 and delay > 0:
                time.sleep(delay)
            calls += 1
            logger.info("[PubScholar] searching %r (page %d)", query, page)
            try:
                items = request_articles(query, page=page, size=page_size)
            except RateLimited as exc:
                logger.warning("[PubScholar] rate limited: %s — stopping further requests", exc)
                rate_limited = True
                break
            except Exception as exc:  # network / API errors on this query
                logger.warning("[PubScholar] request failed: %s", exc)
                break

            added = 0
            for item in items:
                if not isinstance(item, dict):
                    continue
                key = clean_text(item.get("id")) or clean_text(item.get("doi")) or (
                    clean_text(item.get("title")), clean_text(item.get("date"))
                )
                if key in seen:
                    continue
                seen.add(key)
                articles.append(item)
                added += 1
            logger.info("[PubScholar]   +%d new records", added)
            if len(items) < page_size:
                break
        if rate_limited:
            break

    return articles, rate_limited


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch recent papers from PubScholar")
    parser.add_argument("--config", type=str, default=None, help="Research interests config JSON")
    parser.add_argument("--output", type=str, required=True, help="Output JSON file path")
    parser.add_argument("--top-n", type=int, default=10, help="Number of top papers to return")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stderr,
    )

    config: Optional[Dict] = None
    if args.config:
        try:
            with open(args.config, "r", encoding="utf-8-sig") as fh:
                config = json.load(fh)
            logger.info("[PubScholar] loaded config from %s", args.config)
        except Exception as exc:
            logger.warning("[PubScholar] failed to load config %s: %s", args.config, exc)

    articles, rate_limited = fetch_all_articles(config)
    if not articles:
        if rate_limited:
            logger.error("[PubScholar] no results: rate limited by PubScholar (A0500). Try again later.")
        else:
            logger.error("[PubScholar] no results fetched.")
        return 1

    papers = []
    for article in articles:
        paper = article_to_paper(article, config)
        if paper:
            papers.append(paper)

    papers.sort(key=lambda item: item.get("final_score", 0), reverse=True)
    top = papers[: max(1, args.top_n)]

    output = {
        "top_papers": top,
        "total_found": len(articles),
        "total_filtered": len(papers),
        "search_date": datetime.now().strftime("%Y-%m-%d"),
    }
    if rate_limited:
        output["warning"] = "PubScholar rate-limited this search; partial results returned."

    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(output, fh, ensure_ascii=False, indent=2, default=str)

    logger.info("[PubScholar] saved %d papers to %s", len(top), args.output)
    print(json.dumps(output, ensure_ascii=True, indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
