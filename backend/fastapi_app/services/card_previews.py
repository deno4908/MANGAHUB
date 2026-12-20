"""Piggyback a few tiny, private previews on already authorized catalog reads."""
import asyncio
import base64
import hashlib
import io
import json
import logging
import os
import re
import tempfile
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

from starlette.datastructures import Headers, MutableHeaders
from starlette.requests import Request

from fastapi_app.routers import images

log = logging.getLogger(__name__)
_HOME = {
    "/api/manga/homepage", "/api/manga/mangadex/home-banner", "/api/manga/featured",
}
_PATHS = _HOME | {
    "/api/manga/truyenqq-filtered", "/api/manga/mangadex/browse", "/api/manga/browse-all",
    "/api/admin/library/browse", "/api/bookmarks/", "/api/bookmarks/follows", "/api/history/",
}
_DETAIL = re.compile(r"/api/manga/(?:mangadex/)?detail/(?!dcn--)[a-zA-Z0-9._-]{1,240}")
_MAX_BYTES = 24 * 1024  # includes base64 and keys, across the entire grid
_MAX_ROWS = 24
_MAX_SECONDS = 0.035
_LOOKUP_SECONDS = 0.012
_WARM_SECONDS = 0.25  # one bounded, cache-only pass after sending a partial result
_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="card-preview")
_slot = threading.BoundedSemaphore(1)
_lookup_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="card-preview-read")
_lookup_slot = threading.BoundedSemaphore(1)
# Only the single preview thread touches this LRU. A changed file gets a new digest.
_previews = OrderedDict()


def _key(row):
    if not isinstance(row, dict) or row.get("source") in {"damconuong", "uploaded"}:
        return None
    slug = str(row.get("manga_source_slug") or row.get("manga_slug") or row.get("slug") or row.get("id") or "")
    if slug.startswith("dcn--") or len(slug) > 240:
        return None
    raw = str(row.get("manga_thumb") or row.get("thumb_url") or row.get("cover_url") or "")
    src = urlsplit(raw)
    if src.path == "/api/images/img":
        src = urlsplit(parse_qs(src.query).get("url", [""])[0])
    if src.netloc == "uploads.mangadex.org" and src.path.startswith("/covers/"):
        filename = re.sub(r"\.(256|512)\.jpg$", "", src.path[8:])
        key = "m:" + filename + ".256.jpg"
        if images._MD_CARD.fullmatch(key):
            return key
    if not raw or src.path.startswith("/api/manga/mangadex-cover/"):
        mid = re.sub(r"^(?:mdx-|mangadex[:-])", "", slug.lower())
        if re.fullmatch(images._MD_UUID, mid):
            return "d:" + mid
    if not raw or src.path.startswith("/api/manga/truyenqq/cover/"):
        if images._QQ_CARD.fullmatch("q:" + slug):
            return "q:" + slug
    return None


def _saved_files(keys):
    # Match the individual endpoint's fresh then last-known filename order
    # in one cache operation. Never start metadata recovery or contact a CDN.
    ids = {key[2:] for key in keys if key and key.startswith("d:")}
    if not ids:
        return {}
    from fastapi_app.services import mangadex_service as mdx
    prefix = "mangadex:cover-url:v2:"
    try:
        urls = mdx.cache.get_many([prefix + mid + suffix for mid in ids for suffix in ("", ":stale")])
    except Exception:
        return {}
    result = {}
    for mid in ids:
        for suffix in ("", ":stale"):
            url = mdx._valid_cover_url(mid, urls.get(prefix + mid + suffix))
            if url:
                result["d:" + mid] = _key({"cover_url": url})
                break
    return result


def _preview(body, small=False):
    digest = (hashlib.sha256(body).digest(), small)
    if digest in _previews:
        _previews.move_to_end(digest)
        return _previews[digest]
    if not images.Image or not images._detect_image_content_type(body):
        return None
    with images.Image.open(io.BytesIO(body)) as image:
        # A small QQ file can still be wider than 256px (the thumbnail
        # endpoint keeps originals under 40 KiB). Bound decoded pixels too.
        if (image.width > 1024 or image.height > 2048 or image.width * image.height > 1024 * 1024
                or getattr(image, "is_animated", False)):
            return None
        # Keep first-screen detail. Further down the grid a small preview is
        # enough to bridge the wait for the full cover. Use JPEG scaled decode.
        bounds = (28, 46) if small else (64, 104)
        image.draft("RGB", bounds)
        image.thumbnail(bounds, images.Image.Resampling.BILINEAR)
        output = io.BytesIO()
        image.save(output, "WEBP", quality=24 if small else 40, method=1)
    result = base64.b64encode(output.getvalue()).decode("ascii")
    if len(result) > 6144:
        return None
    _previews[digest] = result
    if len(_previews) > 256:
        _previews.popitem(last=False)
    return result


def _larger_artwork(key):
    """Only try local variants of this exact slug / cover filename."""
    if images._QQ_CARD.fullmatch(key):
        from fastapi_app.routers import truyenqq
        for suffix in (":512", ""):
            digest = "qq-v1-" + hashlib.sha256(f"cover:{key[2:]}{suffix}".encode()).hexdigest()
            current = truyenqq._cached_image_file(digest, 86400)
            if current:
                return current
    elif images._MD_CARD.fullmatch(key):
        original = "https://uploads.mangadex.org/covers/" + key[2:-len(".256.jpg")]
        for suffix in (".512.jpg", ""):
            path = images.CACHE_DIR / images._cache_key(original + suffix)
            try:
                return path, path.stat()
            except OSError:
                continue


def _larger_bytes(key, request):
    current = _larger_artwork(key)
    if not current or not 0 < current[1].st_size <= images._INLINE_IMAGE_LIMIT:
        return None
    path, info = current
    if key.startswith("q:"):
        hit = images._serve_cached_file(path, info, request, images.EXT_CONTENT_TYPE[path.suffix], {})
    else:
        hit = images._cached_image_response(path, request)
    return getattr(hit, "body", None)


def _slot_for(key, small, larger=False):
    # An entry can only be reused while the corresponding approved cover
    # still exists, is fresh and has exactly the same file identity.
    current = _larger_artwork(key) if larger else images._card_file(key)
    if not current:
        return None
    path, info = current
    if not 0 < info.st_size <= (images._INLINE_IMAGE_LIMIT if larger else 128 * 1024):
        return None
    identity = (key, small, path.name, info.st_dev, info.st_ino, info.st_size,
                info.st_mtime_ns, info.st_ctime_ns)
    signature = hashlib.sha256(repr(identity).encode()).digest()
    # Fixed slots shared by all app processes, also subject to the normal
    # image pruner. Slot collisions only cause a miss. No Redis or CDN I/O.
    slot = int.from_bytes(signature[:2], 'big') % 1024
    return images.CACHE_DIR / f"card-preview-v1-{slot}.bin", signature


def _read_slot(slot):
    if slot:
        path, signature = slot
        try:
            with path.open("rb") as stream:
                data = stream.read(3105)
            if (len(data) <= 3104 and data.startswith(signature + b"UklGR")
                    and re.fullmatch(rb"[A-Za-z0-9+/]+=*", data[32:])):
                return data[32:].decode("ascii")
        except OSError:
            pass
    return None


def _write_slot(slot, value):
    path, signature = slot
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
            temp = output.name
            output.write(signature + value.encode("ascii"))
        os.replace(temp, path)
    except OSError:
        if temp:
            try:
                os.unlink(temp)
            except OSError:
                pass


def _pack(body, parts):
    if not parts:
        return body
    return body[:-1] + b',"_mh_previews":' + json.dumps(parts, separators=(",", ":")).encode() + b"}"


def _append(body, request, deadline, parts=None, *, slots_only=False):
    payload = json.loads(body)
    listing = payload.get("latest") or payload
    data = listing.get("data") or listing
    rows = data.get("items") or data.get("mangas") or data.get("history") or data.get("bookmarks") or data.get("follows")
    if not rows and request is not None and _DETAIL.fullmatch(request.scope.get("path", "")):
        # Both supported detail formats carry their authorized cover here.
        item = data.get("item") or data.get("manga")
        if isinstance(item, dict) and (item.get("thumb_url") or item.get("cover_url")):
            rows = [item]
    if not isinstance(rows, list) or not rows or "_mh_previews" in payload:
        return body
    if parts is None:
        parts = {}
    budget = _MAX_BYTES - 24
    keys = [_key(row) for row in rows[:_MAX_ROWS]]
    saved = {} if slots_only else _saved_files(keys)
    pending = []
    for index, key in enumerate(dict.fromkeys(k for k in keys if k)):
        if time.monotonic() >= deadline:
            break
        filename = saved.get(key) if key.startswith("d:") else key
        if not filename:
            continue
        wire_key = "d:" + filename[2:] if key.startswith("d:") else key
        small = index >= 6
        slot = _slot_for(filename, small)
        larger = False
        if not slot:
            slot = _slot_for(filename, small, larger=True)
            if slot:
                # Preview only. This is not a 256px hit and must not trigger
                # a futile batch or promote an ID-only save to an exact hit.
                larger = True
                wire_key = "p:" + key
        value = _read_slot(slot)
        if not value:
            pending.append((key, filename, wire_key, small, slot, larger))
        elif (cost := len(wire_key) + len(value) + 6) <= budget:
            parts[wire_key] = value
            budget -= cost

    if slots_only:
        return _pack(body, parts)

    # A new first title must never block the rest of an already-warm grid.
    for key, filename, wire_key, small, slot, larger in pending:
        if time.monotonic() >= deadline or budget < 256:
            break
        try:
            hit = _larger_bytes(filename, request) if larger else images._cached_card_bytes(filename, request)
            # An empty value only saves a futile cache lookup. The ordinary
            # protected request still fetches the image, with normal retries.
            if not hit:
                if len(key) + 6 <= budget:
                    parts[key] = ""
                    budget -= len(key) + 6
                continue
            value = _preview(hit, small=small)
            # For an ID-only save the validated exact filename also lets the
            # browser join the existing 256px packet without another lookup.
            if value and (cost := len(wire_key) + len(value) + 6) <= budget:
                parts[wire_key] = value
                budget -= cost
                if slot and len(value) <= 3072 and slot == _slot_for(filename, small, larger):
                    _write_slot(slot, value)
        except (ValueError, OSError, SyntaxError):
            continue
    return _pack(body, parts)


async def _with_previews(body, scope):
    slot, pool, timeout = _slot, _pool, _MAX_SECONDS
    slots_only = not slot.acquire(blocking=False)
    if slots_only:
        # Home receives several feeds concurrently. Reuse completed previews
        # even when Pillow is busy, with no other encoder, Redis read or queue.
        path = scope.get("path", "")
        if path not in _HOME and not _DETAIL.fullmatch(path):
            return body
        slot, pool, timeout = _lookup_slot, _lookup_pool, min(_LOOKUP_SECONDS, timeout)
        if not slot.acquire(blocking=False):
            return body
    # Publish only completed previews. A slow disk read or first WebP encode
    # must not discard every preceding thumbnail when the response is due.
    parts = {}
    try:
        deadline = time.monotonic() + (timeout if slots_only else max(timeout, _WARM_SECONDS))
        future = pool.submit(_append, body, Request(scope), deadline, parts, slots_only=slots_only)
    except Exception:
        slot.release()
        return body
    # The worker, not the HTTP caller, owns this slot even after a timeout.
    future.add_done_callback(lambda _: slot.release())
    try:
        return await asyncio.wait_for(asyncio.wrap_future(future), timeout=timeout)
    except asyncio.TimeoutError:
        # Single writer only inserts immutable strings. Snapshot once before
        # encoding; the worker retains the slot and can finish warming its LRU.
        return _pack(body, parts.copy())
    except Exception:
        log.debug("Skipping optional inline card previews", exc_info=True)
        return body


class CardPreviewMiddleware:
    """Inside access/maintenance checks. Never buffer streams or alter errors."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or scope.get("method") != "GET"
                or (scope["path"] not in _PATHS and not _DETAIL.fullmatch(scope["path"]))
                or Headers(scope=scope).get("accept") != "application/json; mh-previews=1"):
            return await self.app(scope, receive, send)
        start = None

        async def intercept(message):
            nonlocal start
            if message["type"] == "http.response.start" and message["status"] == 200:
                headers = Headers(raw=message["headers"])
                if (headers.get("content-type") == "application/json" and "content-encoding" not in headers
                        and "etag" not in headers and "content-length" in headers):
                    start = message
                    return
            if start is not None:
                body = message.get("body", b"")
                if (message["type"] == "http.response.body" and not message.get("more_body")
                        and len(body) <= 512 * 1024 and body.startswith(b'{"') and body.endswith(b"}")):
                    updated = await _with_previews(body, scope)
                    if updated is not body:
                        headers = MutableHeaders(scope=start)
                        headers["content-length"] = str(len(updated))
                        headers["cache-control"] = "private, no-store"
                        message = {**message, "body": updated}
                await send(start)
                start = None
            await send(message)

        await self.app(scope, receive, intercept)
