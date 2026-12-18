"""Canonical card labels, without fetching full chapter lists or changing user stats."""
import asyncio
from serverless_runtime import create_task
import json
import re
import time
from collections import OrderedDict
from contextvars import ContextVar

from fastapi import HTTPException
from fastapi_app.services import mangadex_service as mdx, truyenqq_service as qq
from fastapi_app.services.cache_service import cache
from fastapi_app.services.request_coalescing import coalesce_reads

_qq_slots = asyncio.Semaphore(3)
_pending_reads = set()
_pending_identifiers = {}
_BATCH_WAIT_SECONDS = 3.0
_interactive_deadline = ContextVar("card_metadata_deadline", default=None)
_qq_retry_after = OrderedDict()
_QQ_RETRY_SECONDS = 30


def _retain(task, identifiers=()):
    _pending_reads.add(task)
    for identifier in identifiers:
        _pending_identifiers.setdefault(identifier, set()).add(task)

    def finished(done):
        _pending_reads.discard(done)
        for identifier in identifiers:
            tasks = _pending_identifiers.get(identifier, set())
            tasks.discard(done)
            if not tasks:
                _pending_identifiers.pop(identifier, None)
        if not done.cancelled():
            done.exception()

    task.add_done_callback(finished)
    return task


def has_pending_reads(identifiers):
    return any(not task.done() for identifier in identifiers
               for task in _pending_identifiers.get(identifier, ()))


def _read(key, values=None):
    value = cache.get(key) if values is None else values.get(key)
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            pass
    return None


def _from_qq(item):
    canonical = item.get('source_slug') or item['slug']
    return {"id": canonical, "slug": canonical, "source": "truyenqq",
            "title": item.get("name", ""), "cover_url": item.get("cover_url", ""),
            "genres": [genre["name"] for genre in item.get("category", []) if genre.get('name')],
            "tags": [genre["slug"] for genre in item.get("category", []) if genre.get('slug')],
            "status": item.get("status", "ongoing"), "chapters_latest": item.get("chaptersLatest", []),
            "content_rating": item.get("content_rating", "")}


def metadata_keys(identifier):
    return [f"truyenqq:cover-hint:{identifier}", f"truyenqq:detail:{identifier}",
            f"catalog:card-metadata:v1:{identifier}", f"catalog:qq-sync:v1:{identifier}",
            f"truyenqq:cover-source:v1:{identifier}", f"truyenqq:detail-last-good:{identifier}"]


def cached_metadata(identifier, values=None):
    if values is None:
        values = cache.get_many(metadata_keys(identifier))
    hint = _read(f"truyenqq:cover-hint:{identifier}", values) or {}
    item = hint.get("card")
    if not item:
        detail = _read(f"truyenqq:detail:{identifier}", values) or {}
        item = detail.get("data", {}).get("item")
    if isinstance(item, dict) and item.get("name") and item.get("slug"):
        return _from_qq(item)
    status_key = f"catalog:qq-sync:v1:{identifier}"
    if values.get(status_key) == 'missing':
        return None  # A confirmed removal wins over last-good public labels.
    existing = _read(f"catalog:card-metadata:v1:{identifier}", values)
    if existing:
        return existing
    detail = _read(f"truyenqq:detail-last-good:{identifier}", values) or {}
    item = (detail.get('data') or {}).get('item') or {}
    if item.get('source') == 'truyenqq' and item.get('name') and item.get('slug'):
        return _from_qq(item)
    hint = _read(f"truyenqq:cover-source:v1:{identifier}", values) or {}
    item = hint.get('card')
    if not isinstance(item, dict) or not item.get('name'):
        return None
    try:
        stem, number, chapter = qq.identity(hint['url'])
        canonical = f'{stem}-{number}'
        # This exact alias-to-URL binding was stored by a successful QQ read,
        # including alternate titles whose old OTruyen slug differs from QQ.
        # Validate the card against that URL; never infer a numeric suffix.
        if chapter is None and item.get('slug') == canonical:
            return _from_qq(item)
    except (ValueError, TypeError, KeyError):
        pass
    return None


@coalesce_reads(scope=qq._source_read_scope)
async def _qq_metadata(identifier, title=None, *, source_timeout=None):
    existing = await asyncio.to_thread(cached_metadata, identifier)
    if existing:
        return existing
    from fastapi_app.services.catalog_visibility import unmatched
    from truyenapi.truyenapi.service import normalized
    valid_title = bool(title and normalized(title) == normalized(identifier))
    if not valid_title and identifier in await asyncio.to_thread(unmatched, [identifier]):
        return None
    if re.fullmatch(r"[0-9a-f]{24}", identifier):
        return None  # An old OTruyen ObjectId does not identify a QQ book.
    retry_key = (asyncio.get_running_loop(), qq._source_read_scope(), identifier, title)
    retry = _qq_retry_after.get(retry_key)
    if retry and retry[0] > time.monotonic():
        raise HTTPException(503, "Nguồn QQ tạm thời chưa sẵn sàng.", headers=dict(retry[1]))
    _qq_retry_after.pop(retry_key, None)
    async def fetch():
        async with _qq_slots:
            deadline = _interactive_deadline.get()
            if deadline is not None and asyncio.get_running_loop().time() >= deadline:
                raise asyncio.TimeoutError()
            try:
                value = (await qq.run_live("saved_metadata", identifier, title)
                         if valid_title
                         else await qq.run_live("basic", identifier))
                item = _from_qq(await asyncio.to_thread(qq._item, value))
                await asyncio.to_thread(cache.set, f"catalog:card-metadata:v1:{identifier}", json.dumps(item), ttl=qq.COVER_SOURCE_SECONDS)
                return item
            except HTTPException as error:
                if error.status_code == 404:
                    return None
                headers = error.headers or {}
                if headers.get('X-TruyenQQ-Error') == 'http-403' and headers.get('X-TruyenQQ-Transport') in {'edge-source', 'direct'}:
                    # Do not repeatedly resolve the same blocked legacy card.
                    # A valid label learned by any normal read wins above this
                    # short backoff; account/gateway denials never enter it.
                    _qq_retry_after[retry_key] = (time.monotonic() + _QQ_RETRY_SECONDS, dict(headers))
                    _qq_retry_after.move_to_end(retry_key)
                    while len(_qq_retry_after) > 512:
                        _qq_retry_after.popitem(last=False)
                raise
    # Include time queued for the source semaphore in an interactive deadline.
    deadline = _interactive_deadline.get()
    if deadline is not None:
        # Use the exact same timer boundary for active and queued calls. A
        # relative timeout can drift between reading the clock and scheduling,
        # releasing a slot just in time for another request to start.
        async with asyncio.timeout_at(deadline):
            return await fetch()
    return await asyncio.wait_for(fetch(), source_timeout) if source_timeout is not None else await fetch()


def _from_mdx(raw):
    identifier = raw["id"]
    relationships = raw.get("relationships") or []
    parsed = mdx._parse_manga(raw.get("attributes") or {}, identifier,
                            mdx._extract_people_from_relationships(relationships, "author"),
                            mdx._extract_people_from_relationships(relationships, "artist"),
                            mdx._extract_cover_url(identifier, relationships))
    return {"id": identifier, "slug": identifier, "source": "mangadex", "title": parsed["title"],
            "cover_url": parsed["cover_url"], "genres": parsed["genres"], "status": parsed["status"],
            "content_rating": parsed["content_rating"]}


@coalesce_reads
async def _mdx_metadata(identifiers):
    found = {}
    missing = []
    revisions = await asyncio.to_thread(cache.get_many, [f"catalog:book-version:mangadex:{identifier}" for identifier in identifiers])
    keys = {identifier: f"mangadex:metadata:{identifier}:rev={revisions.get('catalog:book-version:mangadex:' + identifier) or ''}"
            for identifier in identifiers}
    values = await asyncio.to_thread(cache.get_many, keys.values())
    fresh = {}
    for identifier in identifiers:
        raw = _read(keys[identifier], values)
        if raw and raw.get("data"):
            found[identifier] = _from_mdx(raw["data"])
        else:
            missing.append(identifier)
    if missing:
        response = await mdx._request_json("/manga", {"ids[]": missing, "limit": len(missing),
            "includes[]": ["cover_art", "author", "artist"],
            "contentRating[]": ["safe", "suggestive", "erotica", "pornographic"]})
        for raw in response.get("data") or []:
            identifier = raw.get("id")
            if identifier in missing:
                found[identifier] = _from_mdx(raw)
                fresh[keys[identifier]] = json.dumps({"data": raw}, ensure_ascii=False)
    labels = {}
    for identifier, item in found.items():
        labels[f"catalog:card-metadata:v1:{identifier}"] = json.dumps(item)
        if item.get("cover_url"):
            labels[f"mangadex:cover-url:v2:{identifier}"] = item["cover_url"]
    await asyncio.gather(
        asyncio.to_thread(cache.set_many, fresh, ttl=mdx.MANGA_DETAIL_TTL),
        asyncio.to_thread(cache.set_many, {key + ":stale": value for key, value in fresh.items()}, ttl=mdx.STALE_TTL),
        asyncio.to_thread(cache.set_many, labels, ttl=3600),
        asyncio.to_thread(mdx._cache_stale_cover_urls,
                          {identifier: item["cover_url"] for identifier, item in found.items() if item.get("cover_url")}, cache),
    )
    return found


async def get_many(identifiers, titles=None, *, source_timeout=None):
    from fastapi_app.routers.manga import _extract_mangadex_id
    result = {}
    missing_mdx = {}
    missing_qq = []
    values = await asyncio.to_thread(cache.get_many, [key for identifier in set(identifiers) for key in metadata_keys(identifier)])
    for identifier in sorted(set(identifiers)):
        item = cached_metadata(identifier, values)
        if item:
            result[identifier] = item
            continue
        mdx_id = _extract_mangadex_id(identifier)
        if mdx_id:
            missing_mdx[identifier] = mdx_id
        else:
            missing_qq.append(identifier)
    async def manga_dex():
        if not missing_mdx:
            return
        try:
            found = await _mdx_metadata(tuple(sorted(set(missing_mdx.values()))))
            for requested, identifier in missing_mdx.items():
                result[requested] = found.get(identifier)
        except (RuntimeError, HTTPException):
            pass
    async def truyen_qq(identifier):
        try:
            result[identifier] = await _qq_metadata(identifier, (titles or {}).get(identifier), source_timeout=source_timeout)
        except (HTTPException, RuntimeError, asyncio.TimeoutError):
            pass
    # Every queued QQ job shares the batch's deadline. Starting a new relative
    # timeout after each thread-backed cache lookup can serially extend the wait.
    context = _interactive_deadline.set(asyncio.get_running_loop().time() + source_timeout
                                        if source_timeout is not None else None)
    try:
        jobs = ([_retain(create_task(manga_dex()), tuple(missing_mdx))] if missing_mdx else [])
        jobs.extend(_retain(create_task(truyen_qq(identifier)), (identifier,)) for identifier in missing_qq)
    finally:
        _interactive_deadline.reset(context)
    if jobs:
        # Return the ready labels without making every card wait for one slow
        # source. Shared reads finish warming the cache for the client's retry.
        await asyncio.wait(jobs, timeout=_BATCH_WAIT_SECONDS)
    return dict(result)
