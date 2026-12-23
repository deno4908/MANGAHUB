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
_PATHS = {
    "/api/manga/homepage", "/api/manga/mangadex/home-banner", "/api/manga/featured",
    "/api/manga/truyenqq-filtered", "/api/manga/mangadex/browse", "/api/manga/browse-all",
    "/api/admin/library/browse", "/api/bookmarks/", "/api/bookmarks/follows", "/api/history/",
}
_MAX_BYTES = 24 * 1024  # includes base64 and keys, across the entire grid
_MAX_ROWS = 24
_MAX_SECONDS = 0.035
_WARM_SECONDS = 0.25  # one bounded, cache-only pass after sending a partial result
_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="card-preview")
_slot = threading.BoundedSemaphore(1)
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
        if image.width > 256 or image.height > 1024 or getattr(image, "is_animated", False):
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


def _slot_for(key, small):
    # An entry can only be reused while the corresponding approved cover
    # still exists, is fresh and has exactly the same file identity.
    current = images._card_file(key)
    if not current:
        return None
    path, info = current
    if not 0 < info.st_size <= 128 * 1024:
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


def _append(body, request, deadline, parts=None):
    payload = json.loads(body)
    listing = payload.get("latest") or payload
    data = listing.get("data") or listing
    rows = data.get("items") or data.get("mangas") or data.get("history") or data.get("bookmarks") or data.get("follows")
    if not isinstance(rows, list) or not rows or "_mh_previews" in payload:
        return body
    if parts is None:
        parts = {}
    budget = _MAX_BYTES - 24
    keys = [_key(row) for row in rows[:_MAX_ROWS]]
    saved = _saved_files(keys)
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
        value = _read_slot(slot)
        if not value:
            pending.append((key, filename, wire_key, small, slot))
        elif (cost := len(wire_key) + len(value) + 6) <= budget:
            parts[wire_key] = value
            budget -= cost

    # A new first title must never block the rest of an already-warm grid.
    for key, filename, wire_key, small, slot in pending:
        if time.monotonic() >= deadline or budget < 256:
            break
        try:
            hit = images._cached_card_bytes(filename, request)
            # An empty value only saves a futile cache lookup. The ordinary
            # protected request still fetches the image, with normal retries.
            if not hit:
                parts[key] = ""
                budget -= len(key) + 6
                continue
            value = _preview(hit, small=small)
            # For an ID-only save the validated exact filename also lets the
            # browser join the existing 256px packet without another lookup.
            if value and (cost := len(wire_key) + len(value) + 6) <= budget:
                parts[wire_key] = value
                budget -= cost
                if slot and len(value) <= 3072 and slot == _slot_for(filename, small):
                    _write_slot(slot, value)
        except (ValueError, OSError, SyntaxError):
            continue
    return _pack(body, parts)


async def _with_previews(body, scope):
    if not _slot.acquire(blocking=False):
        return body
    # Publish only completed previews. A slow disk read or first WebP encode
    # must not discard every preceding thumbnail when the response is due.
    parts = {}
    try:
        future = _pool.submit(_append, body, Request(scope), time.monotonic() + max(_MAX_SECONDS, _WARM_SECONDS), parts)
    except Exception:
        _slot.release()
        return body
    # The worker, not the HTTP caller, owns this slot even after a timeout.
    future.add_done_callback(lambda _: _slot.release())
    try:
        return await asyncio.wait_for(asyncio.wrap_future(future), timeout=_MAX_SECONDS)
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
        if (scope["type"] != "http" or scope.get("method") != "GET" or scope["path"] not in _PATHS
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
