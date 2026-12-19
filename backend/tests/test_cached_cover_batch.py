import asyncio
import hashlib
import os
import time
from urllib.parse import urlencode

import pytest
from starlette.requests import Request

from fastapi_app.routers import images, truyenqq

ID = "b1111111-1111-4111-8111-111111111111"
MD = f"m:{ID}/{ID}.jpg.256.jpg"
QQ = "q:known-comic-123"
JPG = b"\xff\xd8\xff" + b"sample"
WEBP = b"RIFF0000WEBP" + b"sample"


def read(*keys):
    request = Request({"type": "http", "method": "GET", "headers": [],
                       "path": "/api/images/cover-batch", "query_string": urlencode({"c": keys}, doseq=True).encode()})
    return asyncio.run(images.cover_batch(request))


@pytest.fixture
def cards(tmp_path, monkeypatch):
    monkeypatch.setattr(images, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(truyenqq, "IMAGE_CACHE_DIR", tmp_path)
    def forbid(*args, **kwargs):
        raise AssertionError("Cache-only reads must never contact an upstream")
    monkeypatch.setattr(images, "_fetch_image", forbid)
    monkeypatch.setattr(truyenqq.qq, "get_cover_info", forbid)
    qq = tmp_path / ("qq-v1-" + hashlib.sha256(b"cover:known-comic-123:256").hexdigest() + ".webp")
    md = tmp_path / images._cache_key("https://uploads.mangadex.org/covers/" + MD[2:])
    qq.write_bytes(WEBP)
    md.write_bytes(JPG)
    return qq, md


def test_mixed_cache_hits_keep_input_order_and_no_store(cards):
    response = read(MD, QQ)
    assert response.body == JPG + WEBP
    assert response.headers["X-Cover-Parts"] == f"j{len(JPG)},w{len(WEBP)}"
    assert response.headers["Cache-Control"] == "private, no-store"
    assert response.headers["CDN-Cache-Control"] == "no-store"
    assert response.headers["X-Cache"] == "HIT"
    assert read(QQ, MD).body == WEBP + JPG


def test_individual_256_cover_negotiates_webp_without_changing_original_or_chapter(monkeypatch):
    body = JPG + b"x" * 30000
    url = "https://uploads.mangadex.org/covers/" + MD[2:]
    calls = []

    async def original(*args):
        return images.Response(body, media_type="image/jpeg", headers={
            "ETag": '"original"', "X-Cache": "HIT", "Accept-Ranges": "bytes"})

    def compact(data):
        calls.append(data)
        return WEBP

    monkeypatch.setattr(images, "_proxy_original", original)
    monkeypatch.setattr(images, "_compact_card", compact)

    def fetch(path, headers):
        request = Request({"type": "http", "method": "GET", "headers": headers})
        return asyncio.run(images.proxy_image(path, request))

    accept = [(b"accept", b"image/webp, image/*")]
    result = fetch(url, accept)
    assert result.body == WEBP and result.media_type == "image/webp"
    assert result.headers["X-Cache"] == "HIT"
    assert result.headers["ETag"] != '"original"'
    assert result.headers["Content-Length"] == str(len(WEBP))
    assert "accept-ranges" not in result.headers
    for path, headers in [(url, []), (url, accept + [(b"range", b"bytes=0-12")]),
                          (url, accept + [(b"if-none-match", b'"original"')]),
                          (url.replace(".256.", ".512."), accept),
                          (url.replace("/covers/", "/data-saver/"), accept),
                          (url.replace("uploads.mangadex.org", "cdn.example"), accept)]:
        assert fetch(path, headers).body == body
    assert calls == [body]


def test_missing_stale_broken_and_large_cards_are_individual_misses(cards):
    qq, md = cards
    assert read(QQ, "q:other-comic-123", MD).headers["X-Cover-Parts"] == f"w{len(WEBP)},0,j{len(JPG)}"
    old = time.time() - 86401
    os.utime(qq, (old, old))
    assert read(MD, QQ).body == JPG
    for bad in (b"not a jpeg", JPG + b"x" * (128 * 1024)):
        md.write_bytes(bad)
        response = read(MD, QQ)
        assert response.headers["X-Cover-Parts"] == "0,0"
        assert response.body == b""


@pytest.mark.parametrize("keys", [
    [], [QQ], [QQ, QQ], [f"q:comic-{n}" for n in range(7)], [QQ, "q:../other-123"],
    [QQ, "q:chapter/1/1"], [QQ, MD.replace(".256.", ".512.")], [QQ, MD + "?test=1"],
    [QQ, "https://example.com/cover.jpg"], [QQ, "m:../../private.png"],
])
def test_rejects_unsupported_keys_before_disk_io(keys, monkeypatch):
    monkeypatch.setattr(images, "_cached_cards", lambda *args: pytest.fail("unexpected disk access"))
    assert read(*keys).status_code == 400
