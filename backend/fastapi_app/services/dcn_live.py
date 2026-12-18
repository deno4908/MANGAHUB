"""Admin-only live DCN reads. Only parsed results live briefly in process memory."""
import asyncio
import base64
from collections import OrderedDict
from datetime import datetime, timezone
import hashlib
import hmac
import io
import ipaddress
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
from urllib.parse import quote, unquote, urlsplit

from fastapi_app.services.dcn_cipher import decrypt_pages, page_token, seed_for
from urllib.robotparser import RobotFileParser

import httpx
from fastapi import HTTPException
from fastapi_app.services.private_library import image_url, slug, BOOK
from fastapi_app.services.mixed_catalog_store import _title_key
from fastapi_app.services.catalog_io import run_catalog_io

BOT = "MangaHubLab"
DETAIL_TTL = 180
TAG_TTL = 6 * 3600
_count = (0, 0)
_directory_until = 0
_client = None
_cache = OrderedDict()
_tasks = {}
_summaries = OrderedDict()
_start = asyncio.Lock()
_next = 0
_rules = None
_rules_until = 0
_rules_origin = ""
_active_origin = ""
_directory = {}
_slots = asyncio.Semaphore(4)
_session_until = 0
_unlock_error = ""
_fixed = OrderedDict()
_decoders = {}
_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36")
_CHAPTER_HEADERS = {
    "user-agent": _UA,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "vi;q=0.5",
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "same-origin",
    "upgrade-insecure-requests": "1",
}


def enabled():
    """DCN is crawled and shown live. SQLite is not the catalog unless explicitly disabled."""
    return os.getenv("PRIVATE_LIBRARY_DIRECT", "1") != "0"


def parser():
    # Keep the optional reader lazy and independent of the experimental lab.
    from fastapi_app.services import dcn_extract
    return dcn_extract


def _origins():
    configured = os.getenv("DCN_SOURCE_ORIGINS", "").strip()
    if not configured:
        return (parser().ORIGIN,)
    origins = tuple(dict.fromkeys(x.strip().lower().rstrip("/") for x in configured.split(",")))
    if len(origins) > 3 or any(not re.fullmatch(
            r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}", x) for x in origins):
        raise ValueError("Invalid DCN source origin")
    return origins


def _redirect_origin(response, configured):
    # No general redirect following. Accept a domain move, never a different
    # resource, challenge, credentials, custom port, or query parameter.
    if response.status_code not in (301, 302, 307, 308):
        return None
    location = response.headers.get("location", "")
    if "\\" in location or "#" in location or any(ord(c) < 32 for c in location):
        return None
    target = urlsplit(location)
    origin = "https://" + target.netloc.lower()
    if target.scheme != "https" or (origin not in configured and not re.fullmatch(
            r"https://(?:www\.)?damconuong[0-9]{0,3}\.[a-z]{2,24}", origin)):
        return None
    try:
        destination = httpx.URL(location)
    except httpx.InvalidURL:
        return None
    if destination.raw_path != response.request.url.raw_path:
        return None
    return origin


async def _check_origin(origin):
    if origin == parser().ORIGIN:
        return
    host = urlsplit(origin).hostname
    try:
        addresses = await asyncio.wait_for(asyncio.get_running_loop().getaddrinfo(host, 443), timeout=3)
    except OSError as exc:
        raise httpx.ConnectError("Source resolution failed") from exc
    if not addresses or any(not ipaddress.ip_address(a[4][0]).is_global for a in addresses):
        raise ValueError("Non-public source")


def _chapter_path(path):
    parts = [part for part in path.split("/") if part]
    return len(parts) >= 3 and parts[0] == "truyen"


async def _bootstrap_session(origin):
    """In-memory XSRF-TOKEN + dam_co_nuong_session. Not written to the catalog."""
    global _session_until
    if time.monotonic() < _session_until and _client.cookies.get("XSRF-TOKEN") and _client.cookies.get("dam_co_nuong_session"):
        return
    headers = {
        "user-agent": _UA, "accept-language": "vi;q=0.5",
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none",
        "upgrade-insecure-requests": "1",
    }
    home = await _client.get(origin + "/", headers=headers, follow_redirects=True, timeout=20)
    home.raise_for_status()
    token = await _client.get(origin + "/csrf-token", headers={
        "user-agent": _UA, "accept": "application/json", "referer": origin + "/",
        "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin",
    }, follow_redirects=False, timeout=20)
    token.raise_for_status()
    if not (_client.cookies.get("XSRF-TOKEN") and _client.cookies.get("dam_co_nuong_session")):
        raise ValueError("missing session")
    _session_until = time.monotonic() + 20 * 60


async def _read(origin, path, mime, headers=None):
    async with _client.stream("GET", origin + path, follow_redirects=False, headers=headers) as r:
        r.raise_for_status()
        if not r.headers.get("content-type", "").lower().startswith(mime):
            raise ValueError("Unexpected content type")
        data = bytearray()
        async for chunk in r.aiter_bytes():
            data.extend(chunk)
            if len(data) > 4_000_000:
                raise ValueError("Source too large")
        return data.decode("utf8", errors="replace")


async def _source_html(origin, path):
    global _client, _next, _rules, _rules_until, _rules_origin
    async with _start:
        if _client is None:
            _client = httpx.AsyncClient(http2=True, trust_env=False, follow_redirects=False,
                timeout=6, headers={"User-Agent": BOT + "/0.2", "Accept-Language": "vi-VN,vi;q=0.9,en;q=0.5",
                                   "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"})
        if origin != _rules_origin or time.monotonic() >= _rules_until:
            await _check_origin(origin)
            rules = RobotFileParser()
            rules.parse((await _read(origin, "/robots.txt", "text/plain")).splitlines())
            _rules, _rules_until, _rules_origin = rules, time.monotonic() + 3600, origin
        if not _rules.can_fetch(BOT, origin + path):
            raise HTTPException(403)
        if _chapter_path(path):
            try:
                await _bootstrap_session(origin)
            except (httpx.HTTPError, ValueError):
                pass
        await asyncio.sleep(max(0, _next - time.monotonic()))
        _next = time.monotonic() + max(.2, _rules.crawl_delay(BOT) or _rules.crawl_delay("*") or 0)
    headers = None
    if _chapter_path(path):
        headers = dict(_CHAPTER_HEADERS, referer=origin + "/truyen/" + path.split("/")[2])
    return await _read(origin, path, "text/html", headers)


async def _fetch(path):
    global _active_origin, _directory, _directory_until
    url = parser().ORIGIN + path
    if not path.startswith("/") or parser().page_url(url) != url:
        raise HTTPException(404)
    async with _slots:
        configured = _origins()
        origin = _active_origin or configured[0]
        tried = set()
        while True:
            tried.add(origin)
            try:
                html = await _source_html(origin, path)
                break
            except httpx.HTTPStatusError as exc:
                target = _redirect_origin(exc.response, configured)
                if not target or target in tried or len(tried) >= 3:
                    raise
                origin = target
            except (httpx.ConnectError, httpx.ConnectTimeout):
                target = next((item for item in configured if item not in tried), None)
                if not target or len(tried) >= 3:
                    raise
                origin = target
        # Keep one canonical identity for saved links, alert IDs and chapter tokens.
        if origin != parser().ORIGIN:
            html = html.replace(origin.removeprefix("https:") + "/", parser().ORIGIN.removeprefix("https:") + "/")
        directory = [] if path in ("/", "/danh-sach", "/danh-sach?sort=name") and time.monotonic() >= _directory_until else None
        result = await asyncio.to_thread(parser().parse, html, url, latest=path == "/", genre_directory=directory)
        if result.get("kind") == "chapter" and result.get("source_reader"):
            unlocked = await _unlock_chapter(origin, path, result)
            if unlocked:
                result = unlocked
        _active_origin = origin
        if directory:
            _directory = {g["slug"]: g["name"] for g in directory}
            _directory_until = time.monotonic() + 1800
        return result


async def _refresh(path):
    try:
        data = await _fetch(path)
        ttl = {"listing": 60, "detail": DETAIL_TTL, "chapter": 600}[data["kind"]]
        data["observed"] = time.time()
        _cache[path] = (time.monotonic() + ttl, data)
        _cache.move_to_end(path)
        if path in ("/", "/danh-sach", "/danh-sach?sort=name") and time.monotonic() >= _index_until:
            # Avoid competing for source slots with the first screen of cards.
            asyncio.get_running_loop().call_later(5, _warm_index)
        while len(_cache) > 240:
            _cache.popitem(last=False)
        return data
    except (httpx.HTTPError, ValueError) as exc:
        status = getattr(getattr(exc, "response", None), "status_code", 0)
        if status == 404:
            raise HTTPException(404) from None
        if not status or status >= 500:
            cached = _cache.get(path)
            if cached and cached[0] + 120 > time.monotonic():
                return cached[1]
        raise HTTPException(503, "Source unavailable") from None
    finally:
        _tasks.pop(path, None)


async def load(path):
    cached = _cache.get(path)
    now = time.monotonic()
    if cached and cached[0] > now:
        _cache.move_to_end(path)
        return cached[1]
    # Only listings may be served while refreshing. Keep the original observed
    # time, including on a failed refresh; never extend the age of the result.
    recent = cached and cached[1]["kind"] == "listing" and now < cached[0] + 60
    if path not in _tasks:
        if len(_tasks) >= 24:
            if recent:
                return cached[1]
            raise HTTPException(503)
        _tasks[path] = asyncio.create_task(_refresh(path))
        if recent:
            _tasks[path].add_done_callback(lambda task: None if task.cancelled() else task.exception())
    if recent:
        return cached[1]
    return await asyncio.shield(_tasks[path])


async def get_genres():
    if not _directory or time.monotonic() >= _directory_until:
        try:
            await load("/")
        except HTTPException:
            pass
        if not _directory:
            await load("/danh-sach")
    return [{"slug": key, "name": name} for key, name in _directory.items()]


def timestamp(label, observed):
    text = slug(label)
    match = re.fullmatch(r"(\d+)-(giay|phut|gio|ngay|tuan|thang|nam)(?:-truoc)?", text)
    seconds = {"giay": 1, "phut": 60, "gio": 3600, "ngay": 86400, "tuan": 604800, "thang": 2592000, "nam": 31536000}
    if match:
        observed -= int(match[1]) * seconds[match[2]]
    elif text not in ("vua-xong", "vua-moi"):
        return ""
    return datetime.fromtimestamp(observed, timezone.utc).isoformat()


def token(url):
    path = url.removeprefix(parser().ORIGIN + "/truyen/")
    if not re.fullmatch(r"[\w!-]{1,300}/[a-zA-Z0-9_.-]+", path):
        raise ValueError("Invalid chapter")
    return "dcn-p-" + base64.urlsafe_b64encode(path.encode()).decode().rstrip("=")


_genre_source = None
_genre_slugs = {}


def _tags(row):
    global _genre_source, _genre_slugs
    if not row.get("genres"):
        return []
    # A directory refresh replaces the entire mapping.
    if _genre_source is not _directory:
        _genre_slugs = {slug(v): k for k, v in _directory.items()}
        _genre_source = _directory
    return [{"name": g, "slug": _genre_slugs.get(key, key)}
            for g in row["genres"] for key in (slug(g),)]


def _live_image(url):
    checked = image_url(url)
    if _active_origin and checked.startswith(parser().ORIGIN + "/"):
        return _active_origin + checked[len(parser().ORIGIN):]
    return checked


def card(row, observed, genre=""):
    chapter = row.get("latest_chapter") or {}
    key = "dcn-" + row["slug"]
    path = "/truyen/" + row["slug"]
    expires, known = _cache.get(path, (0, {}))
    if expires <= time.monotonic():
        known = {}
    if known and chapter and observed > known["observed"] and known["chapters"][0]["url"] != chapter["url"]:
        _cache.pop(path, None)
        known = {}
    until, summary = _summaries.get(row["slug"], (0, {}))
    if until <= time.monotonic():
        summary = {}
    return dict(source="damconuong", groups=row.get("groups", []), id=key, slug=key, name=row["title"], is_mature=True,
                cover_url=_live_image(row.get("cover_url")), status=summary.get("status", "ongoing"),
                cardTags=known.get("card_tags", summary.get("cardTags", row.get("card_tags", []))),
                tagsResolved=bool(known or summary),
                uploader=known.get("uploader") or summary.get("uploader", ""),
                translator=known.get("translator", summary.get("translator", False)),
                author=known.get("authors") or summary.get("author", []),
                category=summary.get("category") or _tags(known) or _tags(row) or ([{"name": _directory[genre], "slug": genre}] if genre else []),
                updatedAt=timestamp(row.get("updated_label", ""), observed),
                latest=chapter.get("name", ""), latestToken=token(chapter["url"]) if chapter else "")


async def detail(book, *, compact=False):
    if not BOOK.fullmatch(book):
        raise HTTPException(404)
    row = await load("/truyen/" + book)
    result = card(row, row["observed"])
    head = row["chapters"][0]
    result.update(content=row.get("description", ""), author=row.get("authors", []),
                  tagsResolved=True, cardTags=row.get("card_tags", []),
                  uploader=row.get("uploader", ""), translator=row.get("translator", False),
                  latest=head["name"], latestToken=token(head["url"]),
                  updatedAt=row.get("updated_at") or timestamp(head.get("updated_label"), row["observed"]),
                  category=_tags(row),
                  status={"hoan-thanh": "completed", "tam-ngung": "hiatus"}.get(slug(row.get("status")), "ongoing"),
                  chapters=[] if compact else [dict(name=c["name"], token=token(c["url"]), available=True,
                                 uploadDate=timestamp(c.get("updated_label"), row["observed"]),
                                 legacyToken="dcn-ch-" + hashlib.sha256(c["url"].encode()).hexdigest()[:32]) for c in row["chapters"]])
    _summaries[book] = (time.monotonic() + TAG_TTL, {k: v for k, v in result.items() if k not in ("chapters", "content")})
    _summaries.move_to_end(book)
    if len(_summaries) > 1000:
        _summaries.popitem(last=False)
    return result


def chapter_path(value):
    try:
        raw = value.removeprefix("dcn-p-")
        path = "/truyen/" + base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf8")
        if token(parser().ORIGIN + path) != value or path.split("/")[-1] in (".", ".."):
            raise ValueError
    except (ValueError, UnicodeError):
        raise HTTPException(404) from None
    return path


async def chapter(value):
    path = chapter_path(value)
    row = await load(path)
    if row.get("source_reader"):
        unlocked = await _unlock_chapter(_active_origin or parser().ORIGIN, path, row)
        if unlocked:
            row = unlocked
            _cache[path] = (time.monotonic() + 600, unlocked)
        else:
            return {
                "pages": [],
                "availability": "source_reader",
                "reader": "py2",
                "reason": _unlock_error or "unlock failed",
                "source_url": (_active_origin or parser().ORIGIN) + path,
            }
    keys = row.get("scrambles") or []
    pages = []
    for index, url in enumerate(row["pages"]):
        checked = _live_image(url)
        key = keys[index] if index < len(keys) else ""
        if checked and key:
            # Same-origin image route. Do not embed the reassembled bytes in this JSON.
            checked = "/api/images/dcn?src=" + quote(checked, safe="") + "&key=" + quote(key, safe="")
        pages.append(checked)
    if not pages or not all(pages):
        raise HTTPException(502, "Invalid image host")
    return {"pages": pages}


def _cookie_header():
    names = ("XSRF-TOKEN", "dam_co_nuong_session")
    if not _client or any(not _client.cookies.get(name) for name in names):
        return ""
    return "; ".join(f"{name}={_client.cookies.get(name)}" for name in names)


async def _decoder_bytes(origin, decoder, referer):
    cached = _decoders.get(decoder)
    if cached:
        return cached
    response = await _client.get(origin + decoder, headers={
        "user-agent": _UA, "accept": "*/*", "referer": origin + referer,
    }, follow_redirects=False)
    response.raise_for_status()
    if b"export default" not in response.content or len(response.content) > 2_000_000:
        raise ValueError("unexpected reader module")
    _decoders[decoder] = response.content
    return response.content


def _run_opener(decoder, cipher_path, chapter_url, cookie, origin):
    if shutil.which("node") is None:
        raise RuntimeError("node missing")
    opener = r"""
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [decoderFile, cipherPath, chapterUrl, cookieFile, origin] = process.argv.slice(2);
const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
globalThis.window = globalThis;
globalThis.self = globalThis;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: ua, language: "vi", languages: ["vi", "en"], webdriver: false, platform: "Win32" } });
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(chapterUrl) });
globalThis.document = { cookie: readFileSync(cookieFile, "utf8").trim(), referrer: chapterUrl, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, getContext: () => null }) };
function allowed(token) {
  if (typeof token !== "string" || !token.startsWith("/mangas/") || token.includes("..") || token.includes("\\")) return false;
  try { const url = new URL(token, origin); return url.origin === origin && url.pathname.startsWith("/mangas/") && url.pathname.endsWith("/pages"); }
  catch { return false; }
}
const decoder = (await import(pathToFileURL(decoderFile).href)).default;
if (!decoder || typeof decoder.open !== "function") throw new Error("reader module has no open()");
const pages = await decoder.open(cipherPath, async (token) => {
  if (!allowed(token)) throw new Error("reader asked for an unexpected pages path");
  const resp = await fetch(origin + "/_c" + token, { headers: { accept: "application/json", "x-requested-with": "XMLHttpRequest", referer: chapterUrl, "user-agent": ua, cookie: globalThis.document.cookie } });
  if (!resp.ok) throw new Error("pages HTTP " + resp.status);
  return resp.json();
});
if (!Array.isArray(pages) || !pages.length) throw new Error("reader returned no pages");
const urls = [];
for (const item of pages) {
  let parsed;
  try { parsed = new URL(item && item.src); } catch { continue; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search) continue;
  const key = typeof item.key === "string" && /^[A-Za-z0-9._-]{8,80}$/.test(item.key) ? item.key : "";
  urls.push({ src: parsed.href, key });
}
if (!urls.length) throw new Error("reader returned no public image URLs");
process.stdout.write(JSON.stringify(urls));
"""
    folder = tempfile.mkdtemp(prefix="dcn-")
    try:
        script = os.path.join(folder, "open.mjs")
        module = os.path.join(folder, "reader.mjs")
        cookies = os.path.join(folder, "cookie.txt")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(opener)
        with open(module, "wb") as handle:
            handle.write(decoder)
        with open(cookies, "w", encoding="utf-8") as handle:
            handle.write(cookie)
        proc = subprocess.run(
            ["node", script, module, cipher_path, chapter_url, cookies, origin],
            capture_output=True, text=True, timeout=25, check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            raise RuntimeError("reader failed")
        pages = json.loads(proc.stdout)
        if not isinstance(pages, list) or not pages:
            raise RuntimeError("empty pages")
        return pages
    finally:
        shutil.rmtree(folder, ignore_errors=True)


async def _unlock_python(origin, path, cipher_path, module_id):
    seed = seed_for(module_id)
    if not seed or "/" not in cipher_path:
        return None
    slug, chapter = cipher_path.split("/", 1)
    arg = "/mangas/" + quote(slug, safe="") + "/chapters/" + quote(chapter, safe="") + "/pages?_=" + page_token(seed, cipher_path)
    response = await _client.get(origin + "/_c" + arg, headers={
        "accept": "application/json",
        "user-agent": _UA,
        "x-requested-with": "XMLHttpRequest",
        "referer": origin + path,
    }, follow_redirects=False)
    response.raise_for_status()
    packed = response.json().get("e")
    if not isinstance(packed, str) or not packed:
        raise ValueError("empty cipher body")
    return await asyncio.to_thread(decrypt_pages, seed, cipher_path, packed)


def _fail(reason):
    global _unlock_error
    _unlock_error = reason
    return None


async def _unlock_chapter(origin, path, result):
    global _unlock_error
    _unlock_error = ""
    cipher_path = result.get("cipher_path") or ""
    decoder = result.get("cipher_decoder") or ""
    if not cipher_path or not decoder:
        return _fail("missing cipher path")
    if not _cookie_header():
        try:
            await _bootstrap_session(origin)
        except (httpx.HTTPError, ValueError) as exc:
            return _fail("session " + type(exc).__name__)
    if not _cookie_header():
        return _fail("missing session cookie")
    module_id = decoder.rsplit("id=", 1)[-1]
    try:
        pages = await _unlock_python(origin, path, cipher_path, module_id)
    except (httpx.HTTPError, OSError, ValueError, json.JSONDecodeError, KeyError) as exc:
        _unlock_error = "python " + type(exc).__name__
        pages = None
    if not pages and shutil.which("node"):
        try:
            module = await _decoder_bytes(origin, decoder, path)
            pages = await asyncio.to_thread(_run_opener, module, cipher_path, origin + path, _cookie_header(), origin)
        except (httpx.HTTPError, OSError, RuntimeError, ValueError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
            _unlock_error = (_unlock_error + "; " if _unlock_error else "") + "node " + type(exc).__name__
            pages = None
    if not pages:
        return _fail(_unlock_error or "no pages")
    clean = [item for item in pages if isinstance(item, dict) and str(item.get("src", "")).startswith("https://")]
    if not clean:
        return None
    unlocked = dict(result)
    unlocked.pop("source_reader", None)
    unlocked["pages"] = [item["src"] for item in clean]
    unlocked["scrambles"] = [item.get("key") or "" for item in clean]
    return unlocked


def _png_data_url(raw, key):
    try:
        from PIL import Image
    except ImportError:
        return ""
    seed = _decode_key(key)
    if seed is None:
        return ""
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        plan = _slice_plan(seed, image.height)
        if plan is None:
            return ""
        strips, strip_h, perm = plan
        out = Image.new(image.mode, image.size)
        for index, dest in enumerate(perm):
            src_y = index * strip_h
            out.paste(image.crop((0, src_y, image.width, src_y + strip_h)), (0, dest * strip_h))
        used = strips * strip_h
        if image.height > used:
            out.paste(image.crop((0, used, image.width, image.height)), (0, used))
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGB")
        buf = io.BytesIO()
        out.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _decode_key(key):
    alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    if not isinstance(key, str) or len(key) != 46 or not key.startswith("x1."):
        return None
    out = bytearray(32)
    acc = bits = count = 0
    for char in key[3:]:
        value = alpha.find(char)
        if value < 0:
            return None
        acc = ((acc << 6) | value) & 0xFFFF
        bits += 6
        if bits >= 8:
            bits -= 8
            if count < 32:
                out[count] = (acc >> bits) & 0xFF
                count += 1
    return bytes(out) if count == 32 else None


def _slice_plan(seed, height):
    counter = 0
    block = b""
    offset = 0

    def pull():
        nonlocal counter, block, offset
        if offset >= len(block):
            block = hmac.new(seed, struct.pack(">I", counter), hashlib.sha256).digest()
            counter += 1
            offset = 0
        value = struct.unpack_from(">I", block, offset)[0]
        offset += 4
        return value

    def below(limit):
        span = (0x100000000 // limit) * limit
        value = pull()
        while value >= span:
            value = pull()
        return value % limit

    strips = 8 + below(13)
    strip_h = (height // (16 * strips)) * 16
    if strip_h < 16:
        return None
    perm = list(range(strips))
    for index in range(strips - 1, 0, -1):
        swap = below(index + 1)
        perm[index], perm[swap] = perm[swap], perm[index]
    return strips, strip_h, perm


async def render_fixed_image(url, key):
    checked = _live_image(url)
    if not checked:
        raise ValueError("bad image host")
    client = _client
    owns = False
    if client is None:
        client = httpx.AsyncClient(http2=True, trust_env=False, follow_redirects=False, timeout=20,
                                    headers={"User-Agent": _UA})
        owns = True
    try:
        response = await client.get(checked, headers={"accept": "image/*", "user-agent": _UA}, follow_redirects=False)
        response.raise_for_status()
        if len(response.content) > 12_000_000:
            raise ValueError("image too large")
        body = await asyncio.to_thread(_png_bytes, response.content, key)
    finally:
        if owns:
            await client.aclose()
    if not body:
        raise ValueError("could not reassemble")
    return body, "image/png"


def _png_bytes(raw, key):
    try:
        from PIL import Image
    except ImportError:
        return b""
    seed = _decode_key(key)
    if seed is None:
        return b""
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        plan = _slice_plan(seed, image.height)
        if plan is None:
            return b""
        strips, strip_h, perm = plan
        out = Image.new(image.mode, image.size)
        for index, dest in enumerate(perm):
            src_y = index * strip_h
            out.paste(image.crop((0, src_y, image.width, src_y + strip_h)), (0, dest * strip_h))
        used = strips * strip_h
        if image.height > used:
            out.paste(image.crop((0, used, image.width, image.height)), (0, used))
        if out.mode not in ("RGB", "RGBA"):
            out = out.convert("RGB")
        buf = io.BytesIO()
        out.save(buf, format="PNG")
    return buf.getvalue()


async def _fixed_image(url, key):
    checked = _live_image(url)
    if not checked or not key:
        return checked
    hit = _fixed.get((checked, key))
    if hit:
        _fixed.move_to_end((checked, key))
        return hit
    try:
        response = await _client.get(checked, headers={"accept": "image/*", "user-agent": _UA}, follow_redirects=False)
        response.raise_for_status()
        if len(response.content) > 12_000_000:
            return checked
        data_url = await asyncio.to_thread(_png_data_url, response.content, key)
    except (httpx.HTTPError, OSError, ValueError):
        return checked
    if not data_url:
        return checked
    _fixed[(checked, key)] = data_url
    _fixed.move_to_end((checked, key))
    while len(_fixed) > 24:
        _fixed.popitem(last=False)
    return data_url


# DCN publishes title URLs before the chapter-only sitemap shards. Keep only
# validated slugs, never chapters, XML, cookies or a second persistent catalog.
_index = ()
_index_until = 0
_index_task = None


async def _xml_lines(path):
    global _next
    origin = _active_origin or _origins()[0]
    url = origin + path
    async with _start:
        if not _rules or origin != _rules_origin or not _rules.can_fetch(BOT, url):
            raise ValueError("Unavailable sitemap")
        await asyncio.sleep(max(0, _next - time.monotonic()))
        _next = time.monotonic() + max(.2, _rules.crawl_delay(BOT) or _rules.crawl_delay("*") or 0)
    async with _client.stream("GET", url, headers={"Accept": "application/xml,text/xml"}) as res:
        res.raise_for_status()
        if "xml" not in res.headers.get("content-type", "").lower():
            raise ValueError("Not XML")
        buf, size = "", 0
        async for chunk in res.aiter_bytes(65536):
            size += len(chunk)
            if size > 16_000_000:
                raise ValueError("Oversized sitemap")
            parts = (buf + chunk.decode("ascii", "replace")).split("</loc>")
            buf = parts.pop()[-1024:]
            for part in parts:
                loc = part.rpartition("<loc>")[2].strip()
                if loc.startswith(origin + "/"):
                    yield loc[len(origin):]
                elif loc.startswith(parser().ORIGIN + "/"):
                    yield loc[len(parser().ORIGIN):]


async def _refresh_index():
    global _index, _index_until
    try:
        parts = [p async for p in _xml_lines("/sitemap.xml")
                 if re.fullmatch(r"/sitemap_part(?:_\d+)?\.xml", p)]
        keys = {}
        for part in parts[:8]:
            chapters = 0
            async for path in _xml_lines(part):
                if path.startswith("/truyen/"):
                    key = unquote(path[8:])
                    if BOOK.fullmatch(key):
                        keys[key] = None
                    elif "/" in key:
                        chapters += 1
            if chapters and keys:
                break
        if not keys:
            raise ValueError("No books")
        _index = tuple(keys)
        _index_until = time.monotonic() + 21600
    except (httpx.HTTPError, ValueError):
        _index_until = time.monotonic() + 300


def _warm_index():
    global _index_task
    if _client and _rules and time.monotonic() >= _index_until and (not _index_task or _index_task.done()):
        _index_task = asyncio.create_task(_refresh_index())


def _matches(query, recent, keys):
    terms = query.split("-")
    compact = query.replace("-", "")
    found = {}

    def match(book, normalized):
        if query == normalized:
            score = 0
        elif normalized.startswith(query + "-"):
            score = 1
        elif query in normalized:
            score = 2
        elif len(compact) >= 4 and compact in normalized.replace("-", ""):
            score = 3
        elif len(terms) > 1 and all(t in normalized for t in terms):
            score = 4
        else:
            return
        found[book] = min(score, found.get(book, score))

    for book, title in recent:
        match(book, slug(title))
    for book in keys:
        match(book, book.lower() if book.isascii() else slug(book))
    return sorted(found, key=lambda book: (found[book], len(book), book))


async def search_keys(keyword):
    query = slug(keyword)
    if not query:
        return []
    if not _index and not _rules:
        await load("/")
    _warm_index()
    if not _index and _index_task:
        await asyncio.wait({_index_task}, timeout=7)
    recent = [(row["slug"], row["title"]) for _, data in _cache.values()
              for row in (data.get("items", []) + data.get("extras", []) if data["kind"] == "listing" else
                          [data] if data["kind"] == "detail" else [])]
    index = _index
    keys = await asyncio.to_thread(_matches, query, recent, index)
    # A title may have been published since the last daily sitemap.
    if not keys and len(query) >= 5 and "-" in query and BOOK.fullmatch(query):
        try:
            await detail(query, compact=True)
            keys = [query]
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    if not keys and not index:
        # An unfinished or unavailable sitemap cannot confirm a negative match.
        raise HTTPException(503, "Search index unavailable")
    return keys


async def _summary(book, *, tags_only=False):
    expires, summary = _summaries.get(book, (0, {}))
    ttl = TAG_TTL if tags_only else DETAIL_TTL
    if expires - TAG_TTL + ttl > time.monotonic():
        return summary
    try:
        row = await detail(book, compact=True)
    except HTTPException as exc:
        # A recent card is still useful during a temporary source outage.
        # Don't revive removed titles or extend the existing expiry.
        if exc.status_code >= 500 and expires > time.monotonic():
            return summary
        return None
    return {k: v for k, v in row.items() if k not in ("chapters", "content")}


async def metadata_results(books):
    # Keep the same concurrency cap but immediately reuse each free slot.
    # A slow first lookup must not hold up results five and six.
    slots = asyncio.Semaphore(4)

    async def lookup(index, book):
        async with slots:
            return index, await _summary(book)

    pending = [asyncio.create_task(lookup(i, book)) for i, book in enumerate(books)]
    try:
        for task in asyncio.as_completed(pending):
            yield await task
    finally:
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


async def metadata(books):
    rows = [None] * len(books)
    async for index, row in metadata_results(books):
        rows[index] = row
    return [row for row in rows if row]


async def card_updates(books):
    # Leave one of the four source slots free for foreground navigation.
    slots = asyncio.Semaphore(3)

    async def lookup(book):
        async with slots:
            return await _summary(book, tags_only=True)

    pending = []
    try:
        for book in books:
            expires, summary = _summaries.get(book, (0, {}))
            if expires > time.monotonic():
                yield summary
            else:
                pending.append(asyncio.create_task(lookup(book)))
        for task in asyncio.as_completed(pending):
            row = await task
            if row:
                yield row
    finally:
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


async def preview(keyword):
    if keyword:
        keys = await search_keys(keyword)
        return await metadata(keys[:6])
    data = await load("/")
    return [card(row, data["observed"]) for row in data["items"] + data.get("extras", [])]


def _unfiltered(options):
    return not any(options.get(k) for k in ("genres", "keyword", "year", "status", "min_rating"))


def known_count():
    return _count[1] if _count[0] > time.monotonic() else 0


async def catalog_count():
    if known_count():
        return known_count()
    feed = Feed()
    await feed.start(dict(genres=[], keyword="", status="", min_rating=0, year=None))
    return feed.total


class Feed:
    """Translate variable-sized upstream pages to zero-based slices without discarding rows."""
    def __init__(self):
        self.total = 0
        self.items = []
        self.genre = ""
        self.search = []

    def page_path(self, number):
        if number == 1:
            return self.path
        return self.path + ("&" if "?" in self.path else "?") + f"page={number}"

    async def start(self, options, *, defer=False):
        global _count
        if options["min_rating"] or options["year"]:
            return
        genres = options["genres"]
        if genres:
            await get_genres()
            if genres[0] not in _directory:
                return
            self.genre = genres[0]
        self.path = "/the-loai/" + self.genre if self.genre else "/danh-sach"
        alphabetical = options.get("sort") == "alphabetical"
        if options["keyword"] and not genres and not options["status"]:
            if not _index:
                await load(self.path)
            self.search = await search_keys(options["keyword"])
            if alphabetical:
                self.search.sort(key=_title_key)
            self.total = len(self.search)
            return
        # Ask the directory to order the entire collection before taking pages.
        # Keep filtered searches over the RAM window separate from native feeds.
        filtered = options["keyword"] or options["status"] or len(genres) > 1
        if alphabetical and not filtered:
            self.path += "?sort=name"
        # Unfiltered first windows fit entirely in the verified recent feed.
        # The authoritative directory tail is needed for pagination only.
        if not alphabetical and defer and options["page"] == 1 and _unfiltered(options):
            cached = _cache.get(self.path)
            if not cached or cached[0] <= time.monotonic() or "/" in _cache:
                try:
                    latest = await load("/")
                    if len(latest["items"]) >= options["limit"]:
                        self.items = [card(row, latest["observed"]) for row in latest["items"]]
                        self.total = known_count() or len(self.items)
                        return
                except HTTPException:
                    pass
        first = await load(self.path)
        self.size = len(first["items"])
        self.pages = int(first.get("total_pages") or 1)
        if filtered:
            # Search is restricted to the bounded RAM window. No /tim-kiem requests.
            terms = slug(options["keyword"]).split("-")
            candidates = {}
            extras = set(genres[1:])
            details = {r["slug"]: r for _, r in _cache.values() if r["kind"] == "detail"}
            for path, (_, data) in list(_cache.items()):
                if path.split("?")[0] != self.path:
                    continue
                for row in data["items"]:
                    known = details.get(row["slug"], {})
                    if extras and not extras.issubset({slug(g) for g in known.get("genres", [])}):
                        continue
                    if not all(t in slug(row["title"]) for t in terms):
                        continue
                    value = card(row, data["observed"], self.genre)
                    if known:
                        value["status"] = {"hoan-thanh": "completed", "tam-ngung": "hiatus"}.get(slug(known.get("status")), "ongoing")
                    if options["status"] and value["status"] != options["status"]:
                        continue
                    candidates[value["id"]] = value
            self.items = (sorted(candidates.values(), key=lambda x: _title_key(x["name"])) if alphabetical
                          else sorted(candidates.values(), key=lambda x: x["updatedAt"], reverse=True))
            self.total = len(self.items)
            return
        self.total = self.size * self.pages
        exact = first.get("total_items")
        if exact:
            self.total = exact
            if not self.genre:
                _count = (time.monotonic() + 900, self.total)
            return
        known = known_count()
        if not self.genre and (self.pages - 1) * self.size < known <= self.total:
            self.total = known
            return
        if defer and _unfiltered(options) and (options["page"] - 1) * options["limit"] < (self.pages - 1) * self.size:
            return
        tail = _cache.get(self.page_path(self.pages))
        if self.pages > 1:
            if not tail or tail[0] + 3540 < time.monotonic():
                try:
                    last = await load(self.page_path(self.pages))
                except HTTPException:
                    # A temporarily unavailable last page must not block page 1.
                    return
            else:
                last = tail[1]
            self.total -= self.size - len(last["items"])
        if not self.genre:
            _count = (time.monotonic() + 900, self.total)

    async def read(self, offset, count):
        if offset >= self.total or count <= 0:
            return []
        if self.search:
            return await metadata(self.search[offset:offset + count])
        if self.items:
            return self.items[offset:offset + count]
        stop = min(self.total, offset + count)
        start = offset // self.size
        indices = range(start, (stop - 1) // self.size + 1)
        pages = await asyncio.gather(*(load(self.page_path(i+1)) for i in indices))
        if indices[-1] == self.pages - 1:
            self.total = self.size * (self.pages - 1) + len(pages[-1]["items"])
        rows = [(row, data["observed"]) for data in pages for row in data["items"]]
        start = offset % self.size
        return [card(row, observed, self.genre) for row, observed in rows[start:start + count]]


def _stamp(item):
    value = item.get("updatedAt")
    return datetime.fromisoformat(value).timestamp() if value else 0


async def browse(options, *, defer=False):
    feed = Feed()
    await feed.start(options, defer=defer)
    page, limit = options["page"], options["limit"]
    values = await feed.read((page - 1) * limit, limit)
    pending = defer and _unfiltered(options) and not known_count()
    return {"data": {"items": values, "public_count": 0 if pending else None, "params": {"pagination": {"totalItems": feed.total,
            "totalItemsPerPage": limit, "currentPage": page, "totalPages": (feed.total + limit - 1) // limit}}}}


class Combined:
    """Seek the split between two sorted lists. Never persist the DCN side."""
    def __init__(self, options, *, defer=False):
        self.options = options
        self.defer = defer and _unfiltered(options)
        self.pending = None
        self._feed = Feed()
        self._starting = None

    async def __aenter__(self):
        # The unfiltered chronological and A-Z merges always need a private
        # window. Overlap that one read with public moderation and index I/O.
        # Ranked pages can be entirely public, so never speculate for them.
        if self.defer and self.options["sort"] in ("latest", "alphabetical"):
            self._starting = asyncio.create_task(self._feed.start(self.options, defer=True))
        return self

    async def __aexit__(self, *exc):
        if self._starting is not None:
            self._starting.cancel()
            await asyncio.gather(self._starting, return_exceptions=True)

    async def mixed_page(self, store, options):
        feed = self._feed
        if self.defer and options["sort"] in ("popular", "rating"):
            public = await run_catalog_io(store.page, **options)
            rows = public["items"]
            # DCN has no public views/ratings. A fully ranked window is final
            # regardless of what DCN returns, including on a cold origin.
            if public["page"] == options["page"] and len(rows) == options["limit"] and all(
                r["views"] or (options["sort"] == "rating" and (r["rating_count"] or r["rating_average"]))
                for r in rows
            ):
                count = known_count()
                if not count:
                    self.pending = public["total"]
                total = public["total"] + count
                return dict(public, total=total, pages=(total + options["limit"] - 1) // options["limit"])
            try:
                await feed.start(self.options, defer=True)
            except HTTPException:
                return public
        else:
            public, state = await asyncio.gather(run_catalog_io(store.page, **options),
                self._starting or feed.start(self.options, defer=self.defer), return_exceptions=True)
            if isinstance(public, BaseException):
                raise public
            if isinstance(state, BaseException):
                return public
        if self.defer and not known_count():
            self.pending = public["total"]
        if not feed.total:
            return public
        limit, page = options["limit"], options["page"]
        size = public["total"]
        cache = {public["page"] - 1: public["items"]}

        async def at(index):
            n, pos = divmod(index, limit)
            if n not in cache:
                result = await run_catalog_io(store.page, **{**options, "snapshot": public["snapshot"], "page": n+1})
                cache[n] = result["items"]
            return cache[n][pos]

        def rank(row):
            if options["sort"] == "rating" and (row["rating_average"] or row["rating_count"]):
                return float("inf")
            if options["sort"] in ("rating", "popular") and row["views"]:
                return float("inf")
            return row.get("updated", 0)

        offset = (page - 1) * limit
        lo, hi = max(0, offset - size), min(offset, feed.total)
        try:
            # Count how many DCN rows precede this window. Equal timestamps
            # consistently put the public row first, including across page jumps.
            if options["sort"] == "alphabetical" or feed.search:
                # Search results are ranked by relevance, not chronological order.
                # Source has no global A-Z endpoint. Keep membership stable, then sort the window.
                lo = hi = min(hi, max(lo, offset // 2))
            while lo < hi:
                mid = (lo + hi) // 2
                row = await feed.read(mid, 1)
                if row and _stamp(row[0]) > rank(await at(offset - mid - 1)):
                    lo = mid + 1
                else:
                    hi = mid
            pos = offset - lo
            extra = await feed.read(lo, limit)
            items = []
            for _ in range(limit):
                left = await at(pos) if pos < size else None
                if options["sort"] == "alphabetical" or feed.search:
                    take_private = (pos + lo) % 2 == 1
                else:
                    take_private = extra and left and _stamp(extra[0]) > rank(left)
                if extra and (not left or take_private):
                    lo += 1
                    raw = extra.pop(0)
                    items.append(dict(source="damconuong", raw=raw, id=raw["id"], views=0, rating_average=0, rating_count=0))
                elif left:
                    items.append(left)
                    pos += 1
                else:
                    break
        except HTTPException:
            return public
        if options["sort"] == "alphabetical":
            items.sort(key=lambda i: slug(i.get("title") or i["raw"].get("name")))
        total = size + feed.total
        return dict(items=items, snapshot=public["snapshot"], total=total, page=page,
                    limit=limit, pages=(total + limit - 1) // limit)
