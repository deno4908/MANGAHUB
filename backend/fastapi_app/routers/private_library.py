"""Admin-only library. No public catalog writeback, relay or response cache."""
import asyncio
from contextlib import aclosing
import json
import logging
import os
import sqlite3
import time

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse
import httpx

from fastapi_app.dependencies import get_supabase, get_supabase_public
from fastapi_app.services import mixed_browse, dcn_live, library_comments
from fastapi_app.services.private_library import BOOK, TOKEN, image_url, library, library_path
from fastapi_app.services.mixed_catalog_store import CatalogPreparing
from fastapi_app.services.request_coalescing import coalesce_reads

_last_use = 0.0
_tag_queue = None


@coalesce_reads
async def _adult_opt_in(user_id, db):
    result = await asyncio.to_thread(lambda: db.table("user_settings")
        .select("show_mature_content").eq("user_id", user_id).maybe_single().execute())
    return bool(result and result.data and result.data.get("show_mature_content") is True)


class _TagQueue:
    """One bounded, low-priority reader for the first screen of private cards."""

    def __init__(self):
        self.pending = {}
        self.ready = asyncio.Event()
        self.busy = None

    def offer(self, books, *, first=False):
        now = time.monotonic()
        target = {} if first else self.pending
        for book in books:
            if len(target) >= 32:
                break
            if not BOOK.fullmatch(book) or book == self.busy:
                continue
            if dcn_live._summaries.get(book, (0,))[0] > now:
                continue
            target.setdefault(book, None)
        if first and target:
            # The reader's current grid takes precedence over startup work.
            self.pending = dict.fromkeys(list(target | self.pending)[:32])
        if self.pending:
            self.ready.set()

    async def run(self):
        while True:
            await self.ready.wait()
            if dcn_live._tasks:
                # The visible grid and reader own the origin slots.
                await asyncio.sleep(.25)
                continue
            book = next(iter(self.pending))
            del self.pending[book]
            if not self.pending:
                self.ready.clear()
            if dcn_live._summaries.get(book, (0,))[0] > time.monotonic():
                continue
            self.busy = book
            try:
                # Shared with normal lookups. No extra fetch when the reader
                # opens a title that is already in progress.
                await dcn_live.detail(book, compact=True)
            except HTTPException as exc:
                if exc.status_code != 404:
                    self.pending.clear()
                    self.ready.clear()
                    await asyncio.sleep(30)
            except Exception as exc:
                logger.warning("Library tag warmup unavailable (%s)", type(exc).__name__)
                await asyncio.sleep(5)
            finally:
                self.busy = None


async def warm_directory():
    """Prepare the first grid and its tags without delaying application startup."""
    global _tag_queue
    if not dcn_live.enabled() or os.getenv("STANDBY_READY", "").lower() != "true":
        return
    queue = _tag_queue = _TagQueue()
    warming = asyncio.create_task(queue.run())
    initial = True
    try:
        while True:
            if initial or time.monotonic() - _last_use < 300:
                initial = False
                try:
                    directory = await dcn_live.load("/")
                    queue.offer(item["slug"] for item in directory["items"][:24]
                                if len(item.get("genres", ())) < 2)
                    if not dcn_live.known_count():
                        await dcn_live.catalog_count()
                except Exception as exc:
                    logger.warning("DCN directory warmup unavailable (%s)", type(exc).__name__)
            await asyncio.sleep(65)
    finally:
        _tag_queue = None
        warming.cancel()
        await asyncio.gather(warming, return_exceptions=True)


async def require_library_admin(request: Request, db=Depends(get_supabase)):
    global _last_use
    # The API middleware already verified the bearer and fetched a live profile
    # for this exact request. Never reuse a ticket or a previous request's user.
    user = getattr(request.state, "api_user", None)
    if not user or not user.get("id") or getattr(request.state, "access_ticket", None):
        raise HTTPException(401)
    if user.get("role") != "admin":
        raise HTTPException(403)
    try:
        if "_library_opt_in" in user:
            allowed = user["_library_opt_in"] is True
        else:
            allowed = await _adult_opt_in(user["id"], db)
    except Exception:
        raise HTTPException(503, "Settings unavailable") from None
    if not allowed:
        raise HTTPException(403)
    if request.url.path.startswith("/api/admin/library/"):
        _last_use = time.monotonic()


router = APIRouter(dependencies=[Depends(require_library_admin)])
logger = logging.getLogger(__name__)


def private(data):
    return JSONResponse(data, headers={"Cache-Control": "private, no-store", "CDN-Cache-Control": "no-store",
                                      "Vary": "Authorization, Cookie"})


async def private_cards(result):
    if _tag_queue is not None:
        # Includes the grid already prefetched by the client. Only warm its
        # first row and let actual viewport requests handle the rest.
        _tag_queue.offer((row["id"][4:] for row in result["data"]["items"][:6]
                         if row.get("source") == "damconuong" and row.get("id", "").startswith("dcn-")
                         and not row.get("tagsResolved") and len(row.get("category") or ()) < 2), first=True)
    try:
        result = await asyncio.to_thread(library_comments.attach_counts, result)
    except (OSError, sqlite3.Error):
        logger.warning("Private card statistics unavailable")
    return private(result)


@router.get("/preview")
async def preview(keyword: str = Query("", max_length=200)):
    rows = (await dcn_live.preview(keyword.strip()) if dcn_live.enabled()
            else await asyncio.to_thread(lambda: library().preview(keyword.strip())))
    return await private_cards({"data": {"items": rows}})


def _search_page(rows, total, page):
    data = {"items": rows, "params": {"pagination": {
        "totalItems": total, "totalItemsPerPage": 6, "currentPage": page}}}
    if len(rows) < min(6, total - (page - 1) * 6):
        data["source_error"] = "incomplete_metadata"
    return {"data": data}


def _private_stream(lines):
    return StreamingResponse(lines, media_type="application/x-ndjson", headers={
        "Cache-Control": "private, no-store, no-transform", "CDN-Cache-Control": "no-store",
        "Vary": "Authorization, Cookie", "X-Accel-Buffering": "no"})


async def _suggestions(books, total):
    # Early records contain only the fields used by the dropdown. The final
    # record is the complete search page, with the same ranking and counts.
    rows = [None] * len(books)
    async with aclosing(dcn_live.metadata_results(books)) as results:
        async for index, row in results:
            if not row:
                continue
            rows[index] = row
            item = {k: row[k] for k in ("source", "id", "slug", "name", "cover_url", "latest", "latestToken") if k in row}
            yield json.dumps({"rank": index, "item": item}, ensure_ascii=False) + "\n"
    final = await private_cards(_search_page([r for r in rows if r], total, 1))
    yield final.body + b"\n"


@router.get("/search")
async def search(keyword: str = Query(..., min_length=1, max_length=200), page: int = Query(1, ge=1),
                 stream: bool = False):
    if not dcn_live.enabled():
        rows = await asyncio.to_thread(lambda: library().preview(keyword)) if page == 1 else []
        total = len(rows)
    else:
        keys = await dcn_live.search_keys(keyword.strip())
        total = len(keys)
        books = keys[(page - 1) * 6:page * 6]
        if stream and page == 1:
            return _private_stream(_suggestions(books, total))
        rows = await dcn_live.metadata(books)
    return await private_cards(_search_page(rows, total, page))


async def _cached_card_detail(book, stats, remaining):
    # card_updates already fetched the detail to find its tags. Reuse only
    # fresh, small results. Never fetch a book just to prefill a card.
    expires, data = dcn_live._cache.get("/truyen/" + book, (0, {}))
    if (expires - time.monotonic() < 30 or data.get("kind") != "detail"
            or not 1 <= len(data.get("chapters") or ()) <= 24):
        return None
    detail = await dcn_live.detail(book)
    if detail.get("id") != "dcn-" + book:
        return None
    payload = {**detail, **stats, "ttl": int(expires - time.monotonic())}
    size = len(json.dumps(payload, ensure_ascii=False).encode())
    return (payload, size) if size <= min(remaining, 10_240) else None


@router.post("/metadata")
async def metadata(books: list[str], request: Request, stream: bool = False, include_detail: bool = False):
    if len(books) > (12 if stream else 6) or any(not BOOK.fullmatch(book) for book in books):
        raise HTTPException(422)
    books = list(dict.fromkeys(books))
    if stream and dcn_live.enabled():
        async def lines():
            stats = {}
            if include_detail and books:
                try:
                    stats = await asyncio.wait_for(asyncio.to_thread(
                        library_comments.card_activity, request.state.api_user["id"], books), .08)
                except (asyncio.TimeoutError, OSError, sqlite3.Error):
                    pass
            remaining = 32_768
            async for row in dcn_live.card_updates(books):
                book = row.get("id", "").removeprefix("dcn-")
                if remaining > 0 and book in stats:
                    cached = await _cached_card_detail(book, stats[book], remaining)
                    if cached:
                        payload, size = cached
                        remaining -= size
                        row = dict(row, detail=payload)
                yield json.dumps(row, ensure_ascii=False) + "\n"

        return _private_stream(lines())
    return private(await dcn_live.metadata(books) if dcn_live.enabled() else [])


@router.get("/count")
async def count():
    if not dcn_live.enabled():
        raise HTTPException(404)
    return private({"count": await dcn_live.catalog_count()})


@router.get("/genres")
async def genres():
    if dcn_live.enabled():
        return private(await dcn_live.get_genres())
    def offline():
        with library().connection() as db:
            return [{"slug": r[0], "name": r[0]} for r in db.execute("SELECT DISTINCT tag FROM tags ORDER BY tag")]
    return private(await asyncio.to_thread(offline))


@router.get("/browse")
async def browse(
    page: int = Query(1, ge=1), limit: int = Query(24, ge=1, le=24),
    scope: str = Query("all", pattern="^(all|damconuong)$"),
    sort: str = Query("popular", pattern="^(latest|popular|rating|alphabetical)$"),
    genre_slugs: str = Query("", max_length=2000), status: str = Query("", pattern="^(|ongoing|completed|hiatus|cancelled)$"),
    keyword: str = Query("", max_length=200), year: int | None = Query(None, ge=1000, le=3000),
    min_rating: float = Query(0, ge=0, le=5), show_mature: bool = False, feed_snapshot: str = Query("", max_length=64),
    defer_count: bool = False, db=Depends(get_supabase_public),
):
    from fastapi_app.routers.manga import _get_hidden_slugs
    if not show_mature:
        raise HTTPException(403)
    options = dict(page=page, limit=limit, sort=sort, genres=[g for g in genre_slugs.split(",") if g.strip()],
                   status=status, keyword=keyword, year=year, min_rating=min_rating, mature=True, snapshot=feed_snapshot)
    try:
        if dcn_live.enabled():
            if scope == "damconuong":
                return await private_cards(await dcn_live.browse(options, defer=defer_count))
            async with dcn_live.Combined(options, defer=defer_count) as catalog:
                hidden = await _get_hidden_slugs(db)
                result = await mixed_browse.page(db=db, hidden=hidden, catalog=catalog, **options)
            if catalog.pending is not None:
                result["data"]["public_count"] = catalog.pending
            return await private_cards(result)
        if scope == "all":
            hidden = await _get_hidden_slugs(db)
            if not library_path().is_file():
                return private(await mixed_browse.page(db=db, hidden=hidden, **options))
            public = await asyncio.to_thread(mixed_browse.store)
            catalog = await asyncio.to_thread(library, public.path)
            return private(await mixed_browse.page(db=db, hidden=hidden, catalog=catalog, **options))
        options["genres"] = mixed_browse.genre_groups(options["genres"])
        result = await asyncio.to_thread(lambda: library().page(**options))
        return private({"data": {"items": [card["raw"] for card in result["items"]], "feed_snapshot": result["snapshot"],
            "params": {"pagination": {"totalItems": result["total"], "totalItemsPerPage": result["limit"],
                "currentPage": result["page"], "totalPages": result["pages"]}}}})
    except (OSError, sqlite3.Error, CatalogPreparing, RuntimeError) as exc:
        logger.warning("Private library unavailable (%s)", type(exc).__name__)
        raise HTTPException(503, detail="Library unavailable") from None


async def _local_item(path):
    # Optional operator-run lab. No remote URLs, redirects or user credentials.
    port = os.getenv("PRIVATE_LAB_PORT", "")
    if not port.isdecimal() or not 1024 <= int(port) <= 65535:
        return {}
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
            response = await client.get(f"http://127.0.0.1:{port}/api/manga/{path}")
            response.raise_for_status()
            return response.json()["data"]["item"]
    except (httpx.HTTPError, ValueError, TypeError, KeyError):
        return {}


@router.get("/detail/{book}")
async def detail(book: str, request: Request):
    item = await _book_detail(book)
    try:
        stats = await asyncio.to_thread(library_comments.activity, request.state.api_user["id"], book)
    except (OSError, sqlite3.Error):
        logger.warning("Private book statistics unavailable")
        stats = {}
    return private({**item, **stats})


@coalesce_reads
async def _book_detail(book: str):
    if not BOOK.fullmatch(book):
        raise HTTPException(404)
    # DCN books are read from the source, not the SQLite snapshot.
    return await dcn_live.detail(book)


@router.get("/chapter/{token}")
async def chapter(token: str):
    if not TOKEN.fullmatch(token):
        raise HTTPException(404)
    if token.startswith("dcn-p-"):
        return private(await _live_chapter(token))
    pages = await asyncio.to_thread(lambda: library().pages(token))
    if not pages or not all(pages):
        raise HTTPException(404)
    return private({"pages": pages})


@coalesce_reads
async def _live_chapter(token: str):
    # Only share an in-flight manifest. Each request has already passed the
    # live admin and opt-in checks and gets a separate no-store response.
    return await dcn_live.chapter(token)


@router.post("/rating/{book}")
def rate(request: Request, book: str, data: library_comments.Rating):
    return private(library_comments.activity(request.state.api_user["id"], book, data))


@router.post("/view/{book}")
def view(request: Request, book: str, data: library_comments.ReadView):
    return private(library_comments.activity(request.state.api_user["id"], book, data))


@router.get("/history")
def history(request: Request, book: str = ""):
    return private(library_comments.history(request.state.api_user["id"], book))


@router.post("/history")
def edit_history(request: Request, data: library_comments.Progress):
    return private(library_comments.save_progress(request.state.api_user["id"], data))


@router.delete("/history")
def remove_history(request: Request, book: str = Query(...)):
    return private(library_comments.remove_history(request.state.api_user["id"], book))


@router.get("/comments/{book}")
def comments(request: Request, book: str, chapter_id: str = "", page: int = Query(1, ge=1, le=100000)):
    return private(library_comments.list_comments(request.state.api_user["id"], book, chapter_id, page))


@router.post("/comments/{book}")
def manage_comment(request: Request, book: str, data: library_comments.CommentAction):
    return private(library_comments.comment_action(request.state.api_user, book, data))


# Only explicit account choices are persistent. No harvested catalog or chapter data.
def _preferences(user_id, action=None, *, results=None, alert=None, fmp=False):
    import hashlib
    import json
    import tempfile
    from contextlib import contextmanager
    from fastapi_app.services.private_library import BOOK

    from fastapi_app.services import fmp_catalog
    folder = (fmp_catalog.root() if fmp else library_path().parent) / "preferences"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (hashlib.sha256(user_id.encode()).hexdigest() + ".json")

    @contextmanager
    def lock():
        with path.with_suffix(".lock").open("a") as handle:
            if os.name == "posix":
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX)
            yield

    with lock():
        data = json.loads(path.read_text(encoding="utf8")) if path.exists() else {"follow": [], "bookmark": []}
        if action:
            kind = action.get("kind")
            book = action.get("book")
            if kind not in ("follow", "bookmark") or not isinstance(book, str) or not (fmp_catalog.BOOK if fmp else BOOK).fullmatch(book):
                raise HTTPException(422)
            rows = [row for row in data[kind] if row["book"] != book]
            if action.get("active") is True:
                rows.insert(0, {"book": book, "title": str(action.get("title") or book)[:500],
                                "cover": (fmp_catalog.image_url if fmp else image_url)(str(action.get("cover") or "")[:2048])})
            elif action.get("active") is not False:
                raise HTTPException(422)
            if kind == "follow" and action["active"]:
                head = action.get("head")
                if isinstance(head, str) and (fmp_catalog.TOKEN if fmp else TOKEN).fullmatch(head):
                    rows[0]["head"] = head
            data[kind] = rows
        if results:
            _apply_updates(data, results, fmp=fmp)
        if alert:
            remaining = []
            for row in data.get("alerts", []):
                if alert["id"] in ("*", row["id"]):
                    if alert["op"] == "delete":
                        continue
                    row["read"] = True
                remaining.append(row)
            data["alerts"] = remaining
        if action or results or alert:
            with tempfile.NamedTemporaryFile("w", dir=folder, delete=False) as tmp:
                json.dump(data, tmp)
            os.replace(tmp.name, path)
        return data


def _apply_updates(data, results, *, fmp=False):
    from datetime import datetime, timezone
    import hashlib
    alerts = data.setdefault("alerts", [])
    for choice in data["follow"]:
        book = choice["book"]
        if book not in results:
            continue
        previous, chapters, checked = results[book]
        if choice.get("head") != previous or choice.get("checked", 0) >= checked:
            continue  # Concurrent follow change or a newer poll already committed.
        choice["checked"] = checked
        if not chapters:
            continue
        choice["head"] = chapters[0]["token"]
        if not previous:
            continue
        index = next((i for i, ch in enumerate(chapters) if ch["token"] == previous), None)
        if index is None:
            continue  # Replaced/removed chapters are not a reliable new release.
        for ch in reversed(chapters[:min(index, 50)]):
            key = ("fmp:" if fmp else "dcn:") + hashlib.sha256(ch["token"].encode()).hexdigest()
            if not any(a["id"] == key for a in alerts):
                alerts.insert(0, dict(id=key, type="new_chapter", title=choice["title"],
                    message=ch["name"][:250], read=False, createdAt=datetime.now(timezone.utc).isoformat(),
                    chapterId=("fmp--" + book[4:] if fmp else "dcn--" + book) + "." + ch["token"]))
    del alerts[50:]


@router.get("/updates")
async def updates(request: Request):
    import time
    uid = request.state.api_user["id"]
    data = await asyncio.to_thread(_preferences, uid)
    if dcn_live.enabled():
        now = time.time()
        due = sorted((row for row in data["follow"] if now - row.get("checked", 0) >= 180),
                     key=lambda x: x.get("checked", 0))[:3]

        async def check(row):
            try:
                chapters = (await dcn_live.detail(row["book"]))["chapters"]
            except HTTPException:
                chapters = []
            return row["book"], (row.get("head"), chapters, now)

        if due:
            results = dict(await asyncio.gather(*(check(row) for row in due)))
            data = await asyncio.to_thread(_preferences, uid, results=results)
    return private(data.get("alerts", []))


@router.post("/updates")
async def change_alerts(request: Request, action: dict):
    if action.get("op") not in ("read", "delete") or not isinstance(action.get("id"), str):
        raise HTTPException(422)
    data = await asyncio.to_thread(_preferences, request.state.api_user["id"], alert=action)
    return private(data.get("alerts", []))


def _choices(data):
    return {key: data[key] for key in ("follow", "bookmark")}


@router.get("/preferences")
async def preferences(request: Request):
    return private(_choices(await asyncio.to_thread(_preferences, request.state.api_user["id"])))


@router.post("/preferences")
async def save_preferences(request: Request, action: dict):
    return private(_choices(await asyncio.to_thread(_preferences, request.state.api_user["id"], action)))
