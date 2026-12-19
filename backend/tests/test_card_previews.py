import asyncio
import base64
from io import BytesIO
import json
import time

import pytest
from starlette.applications import Starlette
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from fastapi_app.services import card_previews as cards

Image = pytest.importorskip("PIL.Image")
UID = "5272da37-6c69-4ecc-a1e0-d25db7b3e80f"
MD = UID + "/" + UID + ".png"
QQ = {"slug": "comic-5", "thumb_url": "/api/manga/truyenqq/cover/comic-5"}
ITEMS = [QQ, {"slug": UID, "cover_url": "https://uploads.mangadex.org/covers/" + MD + ".512.jpg"}]
HEADERS = {"Accept": "application/json; mh-previews=1"}


def jpeg():
    buf = BytesIO()
    Image.effect_noise((256, 380), 80).convert("RGB").save(buf, "JPEG", quality=95)
    return buf.getvalue()


def client(data, status=200, stream=False):
    async def listing(_):
        if stream:
            return StreamingResponse(iter([b'{"data":', b'[]}']), media_type="application/json")
        return JSONResponse(data, status_code=status)
    app = Starlette(routes=[Route("/{path:path}", listing)])
    app.add_middleware(cards.CardPreviewMiddleware)
    return TestClient(app)


@pytest.mark.parametrize("path, data", [
    ("manga/homepage", {"latest": {"data": {"items": ITEMS}}}),
    ("manga/featured", {"data": {"items": ITEMS}}),
    ("manga/mangadex/home-banner", {"data": {"items": ITEMS}}),
    ("manga/truyenqq-filtered", {"data": {"items": ITEMS}}),
    ("manga/mangadex/browse", {"data": {"items": ITEMS}}),
    ("manga/browse-all", {"data": {"items": ITEMS}}),
    ("admin/library/browse", {"data": {"items": ITEMS}}),
    ("history/", {"history": ITEMS}),
    ("bookmarks/follows", {"follows": ITEMS}),
    ("bookmarks/", {"bookmarks": ITEMS}),
])
def test_inline_only_matching_thumbnails(monkeypatch, path, data):
    body = jpeg()
    monkeypatch.setattr(cards.images, "_cached_card_bytes", lambda *_: body)
    monkeypatch.setattr(cards, "_MAX_SECONDS", 1)
    response = client(data).get("/api/" + path, headers=HEADERS)
    result = response.json()
    previews = result.pop("_mh_previews")
    assert result == data
    assert set(previews) == {"q:comic-5", "m:" + MD + ".256.jpg"}
    assert len(response.content) == int(response.headers["content-length"])
    assert response.headers["cache-control"] == "private, no-store"
    for item in previews.values():
        with Image.open(BytesIO(base64.b64decode(item))) as thumb:
            assert thumb.format == "WEBP" and thumb.width == 64


def test_no_previews_on_errors_streams_writes_or_without_negotiation(monkeypatch):
    def forbidden(*args):
        pytest.fail("Unrelated response triggered preview I/O")
    monkeypatch.setattr(cards, "_with_previews", forbidden)
    data = {"data": {"items": ITEMS}}
    path = "/api/manga/browse-all"
    assert client(data).get(path).json() == data
    assert client(data).get("/api/site-access", headers=HEADERS).json() == data
    assert client(data, 403).get(path, headers=HEADERS).status_code == 403
    assert client(data).post(path, headers=HEADERS).status_code == 405
    assert client(data, stream=True).get(path, headers=HEADERS).json() == {"data": []}


def test_private_non_card_urls_and_partial_cache(monkeypatch):
    body = jpeg()
    seen = []
    def local(key, request):
        seen.append(key)
        return body if key == "q:comic-5" else None
    monkeypatch.setattr(cards.images, "_cached_card_bytes", local)
    rows = [{"source": "damconuong", **QQ}, {"slug": "../file-9"},
            {"slug": "upload-3", "source": "uploaded"},
            {"manga_slug": "comic-5", "manga_thumb": QQ["thumb_url"]}, ITEMS[1], QQ,
            *([QQ] * 18), {"slug": "unseen-24"}]
    raw = json.dumps({"follows": rows}).encode()
    output = cards._append(raw, None, time.monotonic() + 1)
    previews = json.loads(output)["_mh_previews"]
    assert previews["q:comic-5"] and previews["m:" + MD + ".256.jpg"] == ""
    assert seen == ["q:comic-5", "m:" + MD + ".256.jpg"]
    assert 0 < len(output) - len(raw) <= cards._MAX_BYTES


def test_budget_and_busy_encoder_never_queue_a_list(monkeypatch):
    raw = json.dumps({"history": [{"manga_slug": f"test-{i}"} for i in range(20)]}).encode()
    monkeypatch.setattr(cards.images, "_cached_card_bytes", lambda *_: b"image")
    monkeypatch.setattr(cards, "_preview", lambda _, **kw: "a" * 6000)
    assert len(cards._append(raw, None, time.monotonic() + 1)) - len(raw) <= cards._MAX_BYTES
    assert cards._append(raw, None, 0) == raw
    assert cards._slot.acquire(blocking=False)
    try:
        assert asyncio.run(cards._with_previews(raw, {})) == raw
    finally:
        cards._slot.release()


def test_saved_ids_share_a_single_filename_read_without_accepting_a_different_manga(monkeypatch):
    from fastapi_app.services import mangadex_service as mdx
    other = "1272da37-6c69-4ecc-a1e0-d25db7b3e80f"
    rows = [{"manga_slug": "mdx-" + mid} for mid in (UID, other, UID)]
    raw = json.dumps({"bookmarks": rows}).encode()
    reads = []
    def names(keys):
        reads.append(keys)
        return {key: "https://uploads.mangadex.org/covers/" + MD for key in keys}
    monkeypatch.setattr(mdx.cache, "get_many", names)
    body = jpeg()
    monkeypatch.setattr(cards.images, "_cached_card_bytes", lambda key, _: body)
    result = cards._append(raw, None, time.monotonic() + 1)
    assert set(json.loads(result)["_mh_previews"]) == {"d:" + MD + ".256.jpg"}
    assert len(reads) == 1 and len(reads[0]) == 2


def test_preview_entire_cached_grid_stays_bounded_and_keeps_first_row_larger(monkeypatch):
    raw = json.dumps({"history": [{"manga_slug": f"comic-{i}"} for i in range(30)]}).encode()
    body = jpeg()
    monkeypatch.setattr(cards.images, "_cached_card_bytes", lambda *_: body)
    output = cards._append(raw, None, time.monotonic() + 1)
    previews = json.loads(output)["_mh_previews"]
    assert len(output) - len(raw) <= cards._MAX_BYTES
    assert list(previews) == [f"q:comic-{i}" for i in range(24)]
    for i, value in enumerate(previews.values()):
        with Image.open(BytesIO(base64.b64decode(value))) as image:
            assert image.width == (64 if i < 6 else 32)


def test_card_compaction_preserves_dimensions_and_skips_invalid_and_small_images():
    body = jpeg()
    result = cards.images._compact_card(body)
    assert len(result) <= len(body)
    with Image.open(BytesIO(result)) as image:
        assert image.size == (256, 380)
    assert cards.images._compact_card(body) == result
    for other in (b"small", b"\xff\xd8\xff" + b"x" * 40000):
        assert cards.images._compact_card(other) == other
