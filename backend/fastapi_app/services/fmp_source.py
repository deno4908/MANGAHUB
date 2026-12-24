"""Bounded reads of the operator's private crawler. No client headers or URL parameters forwarded."""
import asyncio
import logging
from collections import OrderedDict
import os
import time

from fastapi import HTTPException
import httpx

from . import fmp_catalog as fmp
from .fmp_catalog import BOOK, TOKEN, catalog, card, image_url

_cache = OrderedDict()
_pending = {}
_refresh = None
_next_refresh = 0


async def _fetch(path, ttl):
    port = int(os.getenv("FMP_API_PORT", "3818"))
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=18 if path.startswith("updates?") else 8, follow_redirects=False) as client:
            response = await client.get(f"http://127.0.0.1:{port}/{path}")
            if response.status_code == 404:
                raise HTTPException(404)
            response.raise_for_status()
            body = response.json()
            data = body["data"]
            if path.startswith("updates?") and (body.get("meta") or {}).get("served_from") != "upstream":
                raise ValueError("Offline index")
            if not isinstance(data, dict):
                raise ValueError()
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        old = _cache.get(path)
        if not path.startswith("updates?") and old and old[0] + 600 > time.monotonic():
            return old[1]
        raise HTTPException(503, "Source unavailable") from None
    if len(response.content) <= 256_000:
        _cache[path] = time.monotonic() + ttl, data
        _cache.move_to_end(path)
        while len(_cache) > 128:
            _cache.popitem(last=False)
    return data


async def read(path, ttl=90):
    cached = _cache.get(path)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    if path not in _pending:
        async def run():
            try:
                return await _fetch(path, ttl)
            finally:
                _pending.pop(path, None)
        _pending[path] = asyncio.create_task(run())
    return await asyncio.shield(_pending[path])


def refresh_recent():
    global _refresh, _next_refresh
    if time.monotonic() < _next_refresh or (_refresh and not _refresh.done()):
        return
    _next_refresh = time.monotonic() + 18

    async def refresh():
        try:
            rows = (await read("updates?page=1&limit=24&show_mature=1", 10)).get("items", [])
            for row in rows:
                if not isinstance(row, dict) or not row.get('id'):
                    continue
                path = 'manga/' + str(row['id'])
                cached = _cache.get(path)
                latest = row.get('chaptersLatest') or []
                if cached and latest and latest[0].get('id') not in {
                    ch.get('id') for ch in cached[1].get('item', {}).get('chapters', [])
                }:
                    _cache.pop(path, None)
            genres = [] if await asyncio.to_thread(lambda: catalog().genres()) else (await read("categories", 3600))["items"]
            await asyncio.to_thread(lambda: catalog().refresh(rows, genres))
        except (HTTPException, KeyError, TypeError, ValueError, OSError):
            # The current snapshot remains available during upstream outages.
            return
    _refresh = asyncio.create_task(refresh())


async def _backfill_index():
    # min_rating=0 selects the local crawler index. No calls to the origin,
    # Cloudflare or the user's browser. Don't pollute the interactive LRU.
    port = int(os.getenv("FMP_API_PORT", "3818"))
    known = await asyncio.to_thread(lambda: catalog().indexed_tags())
    added = 0
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False,
                                 follow_redirects=False, timeout=6) as client:
        page = 1
        while page <= 500:
            response = await client.get("/manga", params=dict(
                sort="rating", min_rating=0, show_mature=1, limit=100, page=page))
            response.raise_for_status()
            result = response.json()
            data = result["data"]
            paging = data["pagination"]
            if (result.get("meta", {}).get("served_from") != "index" or paging["page"] != page
                    or len(data["items"]) > 100):
                raise ValueError("Unexpected FMP index response")
            missing = []
            for row in data["items"]:
                key = "fmp-" + str(row.get("id", ""))
                if key not in known or (not known[key] and (row.get("category") or row.get("category_slugs"))):
                    missing.append(row)
            if missing:
                added += await asyncio.to_thread(lambda: catalog().backfill(missing))
            if not paging["has_next"]:
                return added
            page += 1
            await asyncio.sleep(.25)
    raise ValueError("FMP index limit reached")


async def _periodic_backfill():
    await asyncio.sleep(30)
    while True:
        try:
            added = await _backfill_index()
            logging.getLogger(__name__).info("FMP index backfill completed: %d changes", added)
        except (httpx.HTTPError, KeyError, TypeError, ValueError, OSError) as exc:
            logging.getLogger(__name__).warning("FMP index unavailable (%s)", type(exc).__name__)
            await asyncio.sleep(300)
        else:
            await asyncio.sleep(3600)


async def watch_updates():
    # Only run on standby with its own local FapManga service.
    if not (fmp.root() / "cards.jsonl").is_file():
        return
    backfill = asyncio.create_task(_periodic_backfill())
    try:
        await asyncio.to_thread(lambda: catalog().lookup(""))
        while True:
            refresh_recent()
            await asyncio.sleep(20)
    finally:
        backfill.cancel()
        await asyncio.gather(backfill, return_exceptions=True)
        if _refresh and not _refresh.done():
            _refresh.cancel()
            await asyncio.gather(_refresh, return_exceptions=True)


async def detail(book):
    match = BOOK.fullmatch(book)
    if not match or "--" in book:
        raise HTTPException(404)
    mid = match[1]
    path = f"manga/{mid}"
    row = (await read(path, 30)).get("item") or {}
    head = await asyncio.to_thread(lambda: catalog().lookup("fmp-" + mid))
    token = head and head["raw"]["latestToken"]
    if token and not any("fmp-ch-" + str(c.get("id")) == token for c in row.get("chapters") or []):
        # A list update may beat the Node detail cache. Coalesce refreshes and
        # retain the last usable chapter list if the source has a brief outage.
        try:
            fresh = await read(path + "?refresh=1", 20)
            if fresh.get("item", {}).get("chapters") and str(fresh["item"].get("id")) == mid:
                row = fresh["item"]
                if path in _cache:
                    _cache[path] = time.monotonic() + 30, fresh
        except HTTPException:
            pass
    if str(row.get("id")) != mid or not (item := card(row)):
        raise HTTPException(404)
    # Some detail responses omit the tags already supplied by the genre index.
    if head and head["tags"] and not item["tags"]:
        item["raw"].update(category=head["raw"]["category"], tagsResolved=True)
    elif head and not head["tags"] and item["tags"]:
        try:
            await asyncio.to_thread(catalog().enrich_genres, row)
        except OSError:
            pass
    chapters = {}
    for i, ch in enumerate(row.get("chapters") or []):
        cid = str(ch.get("id") or "")
        if (not TOKEN.fullmatch("fmp-ch-" + cid) or not cid.startswith(mid+"--")
                or str(ch.get("manga_id")) != mid or not fmp.eligible({"name":ch.get("chapter_title"),"slug":cid})):
            continue
        name = str(ch.get("chapter_name") or "").strip()
        title = str(ch.get("chapter_title") or "").strip()
        chapters[cid] = dict(token="fmp-ch-" + cid, name=name or title or "Chương chưa có tên",
            title=title, order=ch.get("order") or i+1, available=True,
            uploadDate=ch.get("publish_at") or "", group=ch.get("scanlation_group") or "")
    ordered = sorted(chapters.values(), key=lambda ch: ch["order"], reverse=True)
    return dict(item["raw"], content=row.get("content") or "", chapters=ordered,
                uploader=row.get("uploader") or "FapManga")


async def chapter(token):
    match = TOKEN.fullmatch(token)
    if not match:
        raise HTTPException(404)
    mid, cid = match[1], token[len("fmp-ch-"):]
    info = await detail("fmp:" + mid)
    if not any(ch["token"] == token for ch in info["chapters"]):
        raise HTTPException(404)
    row = (await read(f"chapters/{cid}", 240)).get("item") or {}
    if str(row.get("manga_id")) != mid or str(row.get("id")) != cid:
        raise HTTPException(404)
    images = row.get("chapter_image") or []
    if not isinstance(images, list) or any(not isinstance(i, dict) or type(i.get("image_page")) is not int for i in images):
        raise HTTPException(503, "Invalid chapter")
    images = sorted(images, key=lambda img: img["image_page"])
    pages = [image_url(img.get("image_file") or "") for img in images]
    if not pages or not all(pages) or any(img["image_page"] != i for i, img in enumerate(images, 1)):
        raise HTTPException(503, "Chapter unavailable")
    return {"pages": pages}
