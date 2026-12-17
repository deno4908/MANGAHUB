"""Build MangaHub-compatible payloads (legacy preview, SQLite formatters, and zero-DB direct formatters)."""
import base64
from hashlib import sha256
import json
from urllib.parse import urlencode, urlsplit

from extract import BOOK, ORIGIN, page_url, prefer_chapter


def chapter_id(url):
    return "dcn-ch-" + sha256(url.encode()).hexdigest()[:32]


def encode_chapter_token(url):
    """Create a stateless, DB-free chapter token from a validated /truyen/<slug>/<chapter> URL."""
    checked = page_url(url)
    if not checked:
        return chapter_id(url)
    m = BOOK.fullmatch(urlsplit(checked).path)
    if not m or not m[2]:
        return chapter_id(url)
    raw = f"{m[1]}/{m[2]}".encode("ascii")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return "dcn-p-" + b64


def decode_chapter_token(token):
    """Decode a stateless dcn-p-... chapter token back into a validated public chapter URL."""
    if not token or not token.startswith("dcn-p-") or len(token) > 300:
        return None
    b64 = token[6:]
    pad = "=" * (-len(b64) % 4)
    try:
        decoded = base64.urlsafe_b64decode(b64 + pad).decode("ascii")
    except Exception:
        return None
    if "/" not in decoded or decoded.count("/") != 1:
        return None
    checked = page_url("/truyen/" + decoded)
    if not checked:
        return None
    m = BOOK.fullmatch(urlsplit(checked).path)
    return checked if (m and m[2]) else None


def format_parsed_listing_item(book, *, stateless=True, include_source_url=False, extra_genre=None):
    """Build a compact MangaHub card directly from extract.parse() listing output (no SQLite)."""
    slug = "dcn-" + book["slug"]
    ch = book.get("latest_chapter")
    latest = []
    if ch and ch.get("url"):
        tok = encode_chapter_token(ch["url"]) if stateless else chapter_id(ch["url"])
        ch_entry = {
            "chapter_name": ch.get("number") or ch["name"],
            "chapter_title": ch["name"],
            "chapter_api_data": "/api/manga/chapter/" + tok,
        }
        if include_source_url:
            ch_entry["source_url"] = ch["url"]
        latest.append(ch_entry)
    item = {
        "slug": slug,
        "id": slug,
        "name": book["title"],
        "source": "damconuong",
        "is_mature": True,
        "cover_url": book.get("cover_url") or "",
        "category": [{"name": extra_genre}] if extra_genre else [],
        "chaptersLatest": latest,
    }
    if include_source_url and book.get("url"):
        item["source_url"] = book["url"]
    if book.get("updated_label"):
        item["updatedLabel"] = book["updated_label"]
    return item


def format_parsed_detail(row, *, stateless=True, include_source_url=False, chapter_limit=None, chapter_offset=0):
    """Build a MangaHub detail payload directly from extract.parse() detail output (no SQLite)."""
    slug = "dcn-" + row["slug"]
    chapters = row.get("chapters") or []
    best = None
    for ch in chapters:
        best = prefer_chapter(best, ch)
    if not best and chapters:
        best = chapters[0]

    latest = []
    if best and best.get("url"):
        tok = encode_chapter_token(best["url"]) if stateless else chapter_id(best["url"])
        c_obj = {
            "chapter_name": best.get("number") or best["name"],
            "chapter_title": best["name"],
            "chapter_api_data": "/api/manga/chapter/" + tok,
        }
        if include_source_url:
            c_obj["source_url"] = best["url"]
        latest.append(c_obj)

    sliced = chapters[chapter_offset:chapter_offset + chapter_limit] if chapter_limit is not None else chapters[chapter_offset:]
    refs = []
    for ch in sliced:
        tok = encode_chapter_token(ch["url"]) if stateless else chapter_id(ch["url"])
        ref = {
            "chapter_name": ch.get("number") or ch["name"],
            "chapter_title": ch["name"],
            "chapter_api_data": "/api/manga/chapter/" + tok,
        }
        if include_source_url:
            ref["source_url"] = ch["url"]
        if ch.get("updated_label"):
            ref["updated_label"] = ch["updated_label"]
        refs.append(ref)

    item = {
        "slug": slug,
        "id": slug,
        "name": row["title"],
        "source": "damconuong",
        "is_mature": True,
        "cover_url": row.get("cover_url") or "",
        "category": [{"name": g} for g in (row.get("genres") or [])],
        "chaptersLatest": latest,
        "chapter_count": len(chapters),
        "chapters": [{"server_name": "DCN Direct", "server_data": refs}],
    }
    if include_source_url and row.get("url"):
        item["source_url"] = row["url"]
    if row.get("status"):
        item["status"] = row["status"]
    if row.get("description"):
        item["content"] = row["description"]
    if row.get("updated_at"):
        item["updatedAt"] = row["updated_at"]
    return {"data": {"item": item}}


def format_parsed_chapter(row):
    """Build a MangaHub chapter payload directly from extract.parse() chapter output (no SQLite)."""
    pages = row.get("pages") or []
    keys = row.get("scrambles") or []
    prefix = ""
    if pages:
        idx = pages[0].rfind("/")
        if idx >= 0:
            prefix = pages[0][:idx + 1]
    images = []
    for i, url in enumerate(pages, 1):
        key = keys[i - 1] if i - 1 < len(keys) else ""
        if key:
            query = {"src": url, "key": key}
            if row.get("reader_id"):
                query["mod"] = row["reader_id"]
            url = "/api/manga/unscramble?" + urlencode(query)
        images.append({"image_page": i, "image_file": url})
    return {
        "data": {
            "domain_cdn": prefix,
            "item": {
                "chapter_name": row.get("chapter") or row.get("title") or "",
                "chapter_title": row.get("title") or "",
                "chapter_image": images,
            },
        }
    }


def chapter_ref(ch, *, include_source_url=True):
    ref = {
        "chapter_name": ch.get("number") or ch["name"],
        "chapter_title": ch["name"],
        "chapter_api_data": "/api/manga/chapter/" + chapter_id(ch["url"]),
    }
    if include_source_url and ch.get("url"):
        ref["source_url"] = ch["url"]
    if ch.get("updated_label"):
        ref["updated_label"] = ch["updated_label"]
    return ref


def format_list_item(record, *, include_source_url=False):
    """Build a compact MangaHub-compatible catalog card from a normalized manga row."""
    slug = "dcn-" + record["slug"]
    genres = json.loads(record.get("genres_json") or "[]")
    latest = []
    if record.get("latest_chapter_token"):
        ch_entry = {
            "chapter_name": record.get("latest_chapter_num") or record.get("latest_chapter_name") or "",
            "chapter_title": record.get("latest_chapter_name") or "",
            "chapter_api_data": "/api/manga/chapter/" + record["latest_chapter_token"],
        }
        if include_source_url and record.get("latest_chapter_url"):
            ch_entry["source_url"] = record["latest_chapter_url"]
        latest.append(ch_entry)

    item = {
        "slug": slug,
        "id": slug,
        "name": record["title"],
        "source": "damconuong",
        "is_mature": True,
        "cover_url": record.get("cover_url") or "",
        "category": [{"name": g} for g in genres],
        "chaptersLatest": latest,
    }
    if include_source_url and record.get("url"):
        item["source_url"] = record["url"]
    if record.get("status"):
        item["status"] = record["status"]
    if record.get("chapter_count"):
        item["chapter_count"] = record["chapter_count"]
    if record.get("updated_at"):
        item["updatedAt"] = record["updated_at"]
    if record.get("updated_label"):
        item["updatedLabel"] = record["updated_label"]
    return item


def format_detail_item(manga, chapters, *, needs_prepend=False, include_source_url=False, total_chapters=None):
    """Build a MangaHub-compatible detail payload from normalized SQLite rows."""
    item = format_list_item(manga, include_source_url=include_source_url)
    if manga.get("description"):
        item["content"] = manga["description"]
    refs = []
    for ch in chapters:
        ref = {
            "chapter_name": ch["number"] or ch["name"],
            "chapter_title": ch["name"],
            "chapter_api_data": "/api/manga/chapter/" + ch["token"],
        }
        if include_source_url and ch.get("url"):
            ref["source_url"] = ch["url"]
        if ch.get("updated_label"):
            ref["updated_label"] = ch["updated_label"]
        refs.append(ref)

    listing_update = False
    if needs_prepend and item["chaptersLatest"]:
        refs[:0] = item["chaptersLatest"]
        listing_update = True

    item["chapters"] = [{"server_name": "DCN Lab", "server_data": refs}]
    if total_chapters is not None:
        item["chapter_count"] = total_chapters + (1 if listing_update else 0)
    payload = {"data": {"item": item}}
    if listing_update:
        payload["listing_update"] = True
    return payload


def format_chapter_payload(page_record):
    """Build a MangaHub-compatible chapter reader payload from compressed SQLite storage."""
    return {
        "data": {
            "domain_cdn": page_record.get("cdn_prefix") or "",
            "item": {
                "chapter_name": page_record.get("chapter_num") or page_record.get("title") or "",
                "chapter_title": page_record.get("title") or "",
                "chapter_image": [
                    {"image_page": i, "image_file": url}
                    for i, url in enumerate(page_record["pages"], 1)
                ],
            },
        }
    }


def preview(rows):
    books, details, chapters, latest = {}, {}, {}, []
    for row in rows:
        if row["kind"] == "chapter":
            key = chapter_id(row["url"])
            chapters[key] = {"data": {"item": {"chapter_image": [
                {"image_page": i, "image_file": url} for i, url in enumerate(row["pages"], 1)]}}}
            continue
        is_detail = row["kind"] == "detail"
        for book in [row] if is_detail else row["items"]:
            slug = "dcn-" + book["slug"]
            item = books.setdefault(slug, {"slug": slug, "id": slug, "name": book["title"],
                "source": "damconuong", "source_url": book["url"], "is_mature": True,
                "cover_url": "", "category": [], "chaptersLatest": []})
            item["cover_url"] = book["cover_url"] or item["cover_url"]
            if is_detail:
                item["name"] = book["title"]
                item["category"] = [{"name": genre} for genre in book["genres"]]
                if book.get("status"):
                    item["status"] = book["status"]
                if book.get("description"):
                    item["content"] = book["description"]
                if book.get("updated_at"):
                    item["updatedAt"] = book["updated_at"]
                details[slug] = [chapter_ref(ch) for ch in book["chapters"]]
                candidates = book["chapters"]
            else:
                candidates = [book["latest_chapter"]]
                if row.get("feed") == "latest" and slug not in latest:
                    latest.append(slug)
            for ch in candidates:
                item["_chapter"] = prefer_chapter(item.get("_chapter"), ch)

    for slug, item in books.items():
        ch = item.pop("_chapter", None)
        if ch:
            item["chaptersLatest"] = [chapter_ref(ch)]
    full = {}
    for slug, refs in details.items():
        full[slug] = {"data": {"item": {**books[slug], "chapters": [
            {"server_name": "DCN Lab", "server_data": refs}]}}}
    missing = {ref["source_url"] for refs in details.values() for ref in refs
               if chapter_id(ref["source_url"]) not in chapters}
    missing.update(ref["source_url"] for book in books.values() for ref in book["chaptersLatest"]
                   if chapter_id(ref["source_url"]) not in chapters)
    refresh = [slug for slug, refs in details.items()
               if any(ch["source_url"] not in {ref["source_url"] for ref in refs}
                      for ch in books[slug]["chaptersLatest"])]
    return {"preview_only": True, "source": "damconuong", "is_mature": True,
            "catalog": {"data": {"items": list(books.values())}},
            "latest": {"data": {"items": [books[s] for s in latest]}},
            "details": full, "chapters": chapters,
            "needs_detail_refresh": refresh, "missing_chapter_html": sorted(missing)}
