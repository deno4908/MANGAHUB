import asyncio
import base64
import hashlib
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


@pytest.mark.parametrize("source", ["mangadex", "truyenqq"])
def test_detail_previews_from_exact_larger_file_are_not_card_hits(tmp_path, monkeypatch, source):
    from fastapi_app.routers import truyenqq
    monkeypatch.setattr(cards.images, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(truyenqq, "IMAGE_CACHE_DIR", tmp_path)
    monkeypatch.setattr(cards, "_MAX_SECONDS", 1)
    if source == "truyenqq":
        data = {"data": {"item": QQ}}
        path = "/api/manga/detail/comic-5"
        file = tmp_path / ("qq-v1-" + hashlib.sha256(b"cover:comic-5").hexdigest() + ".jpg")
        key = "q:comic-5"
    else:
        data = {"manga": ITEMS[1]}
        path = "/api/manga/mangadex/detail/" + UID
        file = tmp_path / cards.images._cache_key(ITEMS[1]["cover_url"])
        key = "m:" + MD + ".256.jpg"

    Image.new("RGB", (512, 750), "teal").save(file, format="JPEG")
    api = client(data)
    assert api.get(path).json() == data
    assert client(data, 403).get(path, headers=HEADERS).json() == data
    assert api.get("/api/manga/detail/dcn--comic-5", headers=HEADERS).json() == data
    assert api.get("/api/manga/detail/comic-5/extra", headers=HEADERS).json() == data
    result = api.get(path, headers=HEADERS)
    assert result.headers["cache-control"] == "private, no-store"
    payload = result.json()
    previews = payload.pop("_mh_previews")
    assert payload == data and set(previews) == {"p:" + key}
    with Image.open(BytesIO(base64.b64decode(previews["p:" + key]))) as thumb:
        assert thumb.width == 64 and thumb.format == "WEBP"
    assert cards._slot_for(key, False) is None
    assert cards._read_slot(cards._slot_for(key, False, True)) == previews["p:" + key]
    # The old preview cannot outlive the file, be used for a different
    # filename or stand in for a small thumbnail in a batch.
    file.rename(tmp_path / "wrong.jpg")
    assert api.get(path, headers=HEADERS).json()["_mh_previews"] == {key: ""}


def test_concurrent_home_feed_can_read_slots_without_queueing_an_encode(tmp_path, monkeypatch):
    from starlette.requests import Request
    monkeypatch.setattr(cards.images, "CACHE_DIR", tmp_path)
    # Verify the contents independently of executor startup on a busy CI host.
    monkeypatch.setattr(cards, "_MAX_SECONDS", 1)
    monkeypatch.setattr(cards, "_LOOKUP_SECONDS", 1)
    key = "m:" + MD + ".256.jpg"
    path = tmp_path / cards.images._cache_key("https://uploads.mangadex.org/covers/" + key[2:])
    path.write_bytes(jpeg())
    scope = {"type": "http", "method": "GET", "headers": [], "path": "/api/manga/mangadex/home-banner"}
    raw = json.dumps({"data": {"items": [ITEMS[1]]}}).encode()
    ready = cards._append(raw, Request(scope), time.monotonic() + 1)
    assert json.loads(ready)["_mh_previews"][key]
    def forbid(*args, **kw):
        pytest.fail("Concurrent feed must not decode an image or access the database")
    monkeypatch.setattr(cards, "_saved_files", forbid)
    monkeypatch.setattr(cards, "_preview", forbid)
    monkeypatch.setattr(cards.images, "_cached_card_bytes", forbid)
    with cards._slot:
        assert asyncio.run(cards._with_previews(raw, scope)) == ready
        with cards._lookup_slot:
            assert asyncio.run(cards._with_previews(raw, scope)) == raw
        path.unlink()
        assert asyncio.run(cards._with_previews(raw, scope)) == raw


def test_slow_slot_lookup_returns_original_feed_before_disk_finishes(monkeypatch):
    import threading
    release, done = threading.Event(), threading.Event()
    def slow_lookup(*args, **kwargs):
        release.wait(timeout=2)
        done.set()
        return b'{"late":true}'
    monkeypatch.setattr(cards, "_append", slow_lookup)
    scope = {"type": "http", "method": "GET", "path": "/api/manga/homepage", "headers": []}
    body = b'{"latest":{}}'
    try:
        with cards._slot:
            assert asyncio.run(cards._with_previews(body, scope)) == body
            assert not done.is_set()
    finally:
        release.set()
        cards._lookup_pool.submit(lambda: None).result(timeout=2)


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
    assert len(reads) == 1 and len(reads[0]) == 4


def test_saved_cover_reuses_validated_previous_filename_only_when_fresh_is_absent(monkeypatch):
    from fastapi_app.services import mangadex_service as mdx
    key = "mangadex:cover-url:v2:" + UID
    urls = {key + ":stale": "https://uploads.mangadex.org/covers/" + MD}
    monkeypatch.setattr(mdx.cache, "get_many", lambda keys: urls)
    assert cards._saved_files(["d:" + UID]) == {"d:" + UID: "m:" + MD + ".256.jpg"}
    urls[key] = urls[key + ":stale"].replace(".png", ".jpg")
    assert cards._saved_files(["d:" + UID])["d:" + UID].endswith(".jpg.256.jpg")


def test_shared_preview_requires_matching_file_and_full_signature(tmp_path, monkeypatch):
    from starlette.requests import Request
    monkeypatch.setattr(cards.images, "CACHE_DIR", tmp_path)
    key = "m:" + MD + ".256.jpg"
    path = tmp_path / cards.images._cache_key("https://uploads.mangadex.org/covers/" + key[2:])
    path.write_bytes(jpeg())
    request = Request({"type": "http", "method": "GET", "headers": []})
    raw = json.dumps({"history": [ITEMS[1]]}).encode()
    def read():
        return json.loads(cards._append(raw, request, time.monotonic() + 1))["_mh_previews"][key]
    value = read()
    assert value
    slot = cards._slot_for(key, False)
    assert cards._read_slot(slot) == value
    assert cards._read_slot((slot[0], b"0" * 32)) is None
    cards._previews.clear()
    with monkeypatch.context() as patch:
        patch.setattr(cards, "_preview", lambda *a, **kw: pytest.fail("duplicate encoding"))
        assert read() == value
    path.write_bytes(jpeg() + b"updated")
    assert cards._read_slot(cards._slot_for(key, False)) is None
    path.unlink()
    assert read() == ""


def test_preview_deadline_keeps_finished_items_and_does_not_queue_another_grid(monkeypatch):
    import threading
    release = threading.Event()
    def read(key, _):
        if key == "q:slow-2":
            release.wait(1)
        return b"image"
    monkeypatch.setattr(cards.images, "_cached_card_bytes", read)
    monkeypatch.setattr(cards, "_preview", lambda *args, **kw: "ready")
    monkeypatch.setattr(cards, "_MAX_SECONDS", .06)
    body = b'{"history":[{"slug":"first-1"},{"slug":"slow-2"}]}'
    async def test():
        try:
            scope = {"type": "http", "method": "GET", "headers": []}
            result = await cards._with_previews(body, scope)
            assert json.loads(result)["_mh_previews"] == {"q:first-1": "ready"}
            assert await cards._with_previews(body, scope) == body
        finally:
            release.set()
            cards._pool.submit(lambda: None).result(timeout=1)
    asyncio.run(test())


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
            assert image.width == (64 if i < 6 else 28)


def test_card_compaction_preserves_dimensions_and_skips_invalid_and_small_images():
    body = jpeg()
    result = cards.images._compact_card(body)
    assert len(result) <= len(body)
    with Image.open(BytesIO(result)) as image:
        assert image.size == (256, 380)
    assert cards.images._compact_card(body) == result
    for other in (b"small", b"\xff\xd8\xff" + b"x" * 40000):
        assert cards.images._compact_card(other) == other
