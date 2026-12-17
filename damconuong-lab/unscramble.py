"""Reassemble sliced chapter pages with a sharp pixel copy. No seam blur."""
from __future__ import annotations

import hashlib
import hmac
import io
import json
from pathlib import Path
import re
import struct
import subprocess
from threading import Lock
from urllib.parse import urlsplit

ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
PREFIX = "x1."
KEY_RE_LEN = 46
IMAGE_EXT = (".webp", ".jpg", ".jpeg", ".png", ".gif", ".avif", ".bmp")
BLOCKED_HOSTS = frozenset({"localhost", "127.0.0.1", "0.0.0.0"})


def valid_image_url(url):
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    path = parts.path.lower()
    return (
        parts.scheme == "https"
        and bool(host)
        and host not in BLOCKED_HOSTS
        and not host.endswith(".local")
        and not parts.username
        and not parts.password
        and not parts.query
        and not parts.fragment
        and path.endswith(IMAGE_EXT)
    )


def decode_key(key):
    if not isinstance(key, str) or len(key) != KEY_RE_LEN or not key.startswith(PREFIX):
        return None
    out = bytearray(32)
    acc = 0
    bits = 0
    count = 0
    for char in key[len(PREFIX):]:
        value = ALPHA.find(char)
        if value < 0:
            return None
        acc = ((acc << 6) | value) & 0xFFFF
        bits += 6
        if bits >= 8:
            bits -= 8
            if count < len(out):
                out[count] = (acc >> bits) & 0xFF
                count += 1
    return bytes(out) if count == 32 else None


def _rand_below(pull, limit):
    span = (0x100000000 // limit) * limit
    value = pull()
    while value >= span:
        value = pull()
    return value % limit


def slice_plan(seed, height):
    """Same strip order as the source reader's paint() drawImage calls."""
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

    strips = 8 + _rand_below(pull, 13)
    strip_h = (height // (16 * strips)) * 16
    if strip_h < 16:
        return None
    perm = list(range(strips))
    for index in range(strips - 1, 0, -1):
        swap = _rand_below(pull, index + 1)
        perm[index], perm[swap] = perm[swap], perm[index]
    return strips, strip_h, perm


def reassemble(image, key):
    seed = decode_key(key)
    if seed is None:
        raise ValueError("bad scramble key")
    plan = slice_plan(seed, image.height)
    if plan is None:
        return image
    strips, strip_h, perm = plan
    from PIL import Image

    out = Image.new(image.mode, image.size)
    width = image.width
    for index, dest in enumerate(perm):
        src_y = index * strip_h
        strip = image.crop((0, src_y, width, src_y + strip_h))
        out.paste(strip, (0, dest * strip_h))
    used = strips * strip_h
    if image.height > used:
        rest = image.crop((0, used, width, image.height))
        out.paste(rest, (0, used))
    return out


def apply_rects(image, rects):
    from PIL import Image

    out = Image.new(image.mode, image.size)
    for sx, sy, sw, sh, dx, dy, dw, dh in rects:
        sx, sy, sw, sh = int(sx), int(sy), int(sw), int(sh)
        dx, dy, dw, dh = int(dx), int(dy), int(dw), int(dh)
        if sw < 1 or sh < 1 or dw < 1 or dh < 1:
            continue
        strip = image.crop((sx, sy, sx + sw, sy + sh))
        if strip.size != (dw, dh):
            strip = strip.resize((dw, dh), Image.Resampling.NEAREST)
        out.paste(strip, (dx, dy))
    return out


_RECTS = {}
_RECTS_LOCK = Lock()


def reader_rects(module_id, key, width, height):
    """Strip map from the reader module that belongs to this chapter, any story."""
    if not re.fullmatch(r"[A-Za-z0-9]{4,32}", module_id or ""):
        raise ValueError("bad reader module")
    if not re.fullmatch(r"[A-Za-z0-9._-]{8,80}", key or ""):
        raise ValueError("bad scramble key")
    cache_id = (module_id, key, int(width), int(height))
    with _RECTS_LOCK:
        cached = _RECTS.get(cache_id)
    if cached:
        return cached
    path = Path(__file__).resolve().parent / "output" / "cache" / f"reader-{module_id}.mjs"
    if not path.is_file():
        raise ValueError("reader module is not cached")
    proc = subprocess.run(
        ["node", str(Path(__file__).resolve().parent / "slice_map.mjs"), str(path), key, str(int(width)), str(int(height))],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise ValueError("reader slice map failed")
    rects = json.loads(proc.stdout)
    if not isinstance(rects, list) or not rects or not all(isinstance(item, list) and len(item) == 8 for item in rects):
        raise ValueError("empty slice map")
    with _RECTS_LOCK:
        _RECTS[cache_id] = rects
        while len(_RECTS) > 256:
            _RECTS.pop(next(iter(_RECTS)))
    return rects


def reassemble_bytes(raw, key, module_id=""):
    from PIL import Image

    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        fixed = None
        if module_id:
            try:
                fixed = apply_rects(image, reader_rects(module_id, key, image.width, image.height))
            except (ValueError, OSError, json.JSONDecodeError, subprocess.SubprocessError):
                fixed = None
        if fixed is None:
            fixed = reassemble(image, key)
        if fixed.mode not in ("RGB", "RGBA"):
            fixed = fixed.convert("RGBA" if "A" in image.getbands() else "RGB")
        buf = io.BytesIO()
        fixed.save(buf, format="PNG")
        return buf.getvalue(), "image/png"
