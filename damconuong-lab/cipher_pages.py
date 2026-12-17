"""Fill chapter shells with the image URLs the source reader loads for that page."""
from __future__ import annotations

from html import escape
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from extract import HTML_PARSER, ORIGIN

ROOT = Path(__file__).resolve().parent
OPENER = ROOT / "cipher_open.mjs"
CACHE = ROOT / "output" / "cache"
DECODER_URL = re.compile(r"/js/[A-Za-z0-9._-]+\.js\?id=([A-Za-z0-9]+)")
NODE_TIMEOUT = 25


class ChapterReaderError(ValueError):
    """The source reader module did not return page URLs."""


def patched_reader_source():
    """Reader module with the off-site host guard removed, so paint() can run locally."""
    files = sorted(CACHE.glob("reader-*.mjs"), key=lambda path: path.stat().st_mtime, reverse=True)
    if not files:
        return None
    text = files[0].read_text(encoding="utf-8")
    marker = "function _0x1578d2("
    pos = text.find(marker)
    if pos < 0:
        return text
    start = text.find("{", pos)
    depth = 0
    end = None
    for index in range(start, len(text)):
        char = text[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                end = index
                break
    if end is None:
        return text
    return text[:pos] + "function _0x1578d2(){return;}" + text[end + 1:]


def _chapter_key(url):
    parts = [part for part in urlsplit(url).path.split("/") if part]
    if len(parts) < 3 or parts[0] != "truyen":
        return None
    return parts[1] + "/" + parts[2]


def _decoder_file(client, decoder_url, page_url):
    match = DECODER_URL.fullmatch(decoder_url or "")
    if not match:
        raise ChapterReaderError("Chapter reader: unexpected reader module")
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / f"reader-{match[1]}.mjs"
    if target.is_file() and target.stat().st_size > 1000:
        return target
    response = client.get(
        ORIGIN + decoder_url,
        headers={"Accept": "*/*", "Referer": page_url},
    )
    if response.status_code != 200 or len(response.content) < 1000:
        raise ChapterReaderError("Chapter reader: could not load reader module")
    if b"export default" not in response.content:
        raise ChapterReaderError("Chapter reader: module is not a reader export")
    target.write_bytes(response.content)
    return target


def _cookie_header(client):
    names = ("XSRF-TOKEN", "dam_co_nuong_session")
    missing = [name for name in names if not client.cookies.get(name)]
    if missing:
        raise ChapterReaderError("Chapter reader: missing session cookie")
    return "; ".join(f"{name}={client.cookies.get(name)}" for name in names)


def image_urls(client, url, html):
    """Return CDN page URLs for a cipher chapter shell, or None when not a shell."""
    key = _chapter_key(url)
    if not key or "data-cipher-path" not in html:
        return None
    soup = BeautifulSoup(html, HTML_PARSER)
    box = soup.select_one("#chapter-content")
    if box is None:
        return None
    if box.find("img"):
        return None
    cipher_path = (box.get("data-cipher-path") or "").strip().strip("/")
    # Use the path this page itself published. Do not require one slug spelling.
    if (
        not cipher_path
        or len(cipher_path) > 200
        or ".." in cipher_path
        or "\\" in cipher_path
        or "://" in cipher_path
        or cipher_path.startswith("/")
    ):
        raise ChapterReaderError("Chapter reader: unexpected page path")
    if shutil.which("node") is None:
        raise ChapterReaderError("Chapter reader: Node.js is required to load chapter pages")
    decoder = _decoder_file(client, box.get("data-cipher-decoder") or "", url)
    cookie = _cookie_header(client)
    handle = tempfile.NamedTemporaryFile("w", encoding="utf-8", prefix="dcn-ck-", suffix=".txt", delete=False)
    cookie_path = Path(handle.name)
    try:
        handle.write(cookie)
        handle.close()
        try:
            proc = subprocess.run(
                ["node", str(OPENER), str(decoder), cipher_path, url, str(cookie_path)],
                cwd=str(ROOT),
                capture_output=True,
                text=True,
                timeout=NODE_TIMEOUT,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise ChapterReaderError("Chapter reader: timed out loading pages") from exc
    finally:
        cookie_path.unlink(missing_ok=True)
    if proc.returncode != 0 or not proc.stdout.strip():
        detail = (proc.stderr or proc.stdout or "reader failed").strip().splitlines()[-1][:180]
        raise ChapterReaderError("Chapter reader: " + detail)
    try:
        urls = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ChapterReaderError("Chapter reader: bad page list") from exc
    if not isinstance(urls, list) or not urls:
        raise ChapterReaderError("Chapter reader: empty page list")
    clean = []
    for item in urls:
        if isinstance(item, str):
            src, key = item, ""
        elif isinstance(item, dict):
            src, key = item.get("src") or "", item.get("key") or ""
        else:
            continue
        if not isinstance(src, str) or not src.startswith("https://"):
            continue
        parsed = urlsplit(src)
        if parsed.scheme != "https" or parsed.query or parsed.username:
            continue
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9._-]{8,80}", key):
            key = ""
        clean.append({"src": parsed.geturl(), "key": key})
    if not clean:
        raise ChapterReaderError("Chapter reader: no public image URLs")
    return clean


def inject_chapter_images(html, pages):
    parts = []
    for index, page in enumerate(pages):
        src = page["src"] if isinstance(page, dict) else page
        key = page.get("key") if isinstance(page, dict) else ""
        extra = f' data-scramble="{escape(key, quote=True)}"' if key else ""
        parts.append(
            f'<img class="chapter-img" data-index="{index}"{extra} src="{escape(src, quote=True)}">'
        )
    imgs = "".join(parts)
    soup = BeautifulSoup(html, HTML_PARSER)
    box = soup.select_one("#chapter-content")
    if box is None:
        raise ChapterReaderError("Chapter reader: missing chapter container")
    fragment = BeautifulSoup(imgs, HTML_PARSER)
    for img in fragment.find_all("img"):
        box.append(img)
    return str(soup)
