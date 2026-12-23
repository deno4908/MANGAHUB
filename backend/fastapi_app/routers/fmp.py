"""Authenticated, opt-in only. The crawler is never routed publicly."""
import asyncio
import time

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from fastapi_app.dependencies import get_supabase_public
from fastapi_app.routers import private_library as private
from fastapi_app.services import dcn_live, mixed_browse, fmp_catalog as fmp, fmp_source as source, fmp_activity as social
from fastapi_app.services.library_comments import Progress, CommentAction
from fastapi_app.services.mixed_catalog_store import CatalogPreparing


router = APIRouter(dependencies=[Depends(private.require_library_admin)])


class Combined:
    def __init__(self, with_dcn):
        self.with_dcn = with_dcn

    async def mixed_page(self, public, options):
        store = fmp.CombinedCatalog(public)
        if self.with_dcn:
            async with dcn_live.Combined(self.with_dcn, defer=True) as combined:
                return await combined.mixed_page(store, options)
        return await asyncio.to_thread(store.page, **options)


@router.get("/browse")
async def browse(request: Request, page: int = Query(1, ge=1), limit: int = Query(24, ge=1, le=24),
                 home: bool = False, scope: str = Query("fapmanga", pattern="^(all|fapmanga)$"),
                 sort: str = Query("latest", pattern="^(latest|popular|rating|alphabetical)$"),
                 genre_slugs: str = Query("", max_length=2000), status: str = Query("", pattern="^(|ongoing|completed|hiatus|cancelled)$"),
                 keyword: str = Query("", max_length=200), year: int | None = Query(None, ge=1000, le=3000),
                 min_rating: float = Query(0, ge=0, le=5), feed_snapshot: str = Query("", max_length=64),
                 db=Depends(get_supabase_public)):
    from fastapi_app.routers.manga import _get_hidden_slugs
    options = dict(page=page, limit=limit, sort=sort, genres=[g for g in genre_slugs.split(",") if g.strip()],
                   status=status, keyword=keyword, year=year, min_rating=min_rating, mature=True, snapshot=feed_snapshot)
    source.refresh_recent()
    hidden = await _get_hidden_slugs(db)
    try:
        if scope == "all":
            admin = request.state.api_user.get("role") == "admin" and dcn_live.enabled()
            data = await mixed_browse.page(db=db, hidden=hidden, catalog=Combined(options if admin else None), **options)
            return await private.private_cards(data) if admin else private.private(data)
        options["genres"] = mixed_browse.genre_groups(options["genres"])
        result = await asyncio.to_thread(lambda: fmp.catalog().page(hidden=hidden, **options))
        items = [dict(r["raw"], rating_average=r["rating_average"], rating_count=r["rating_count"],
                      views=r["views"]) for r in result["items"]]
        if page > result["pages"]:
            items = []
        ranking = {}
        if home and page == 1 and not keyword and sort == "latest":
            # Reuse the Home request. Only include MangaHub activity, keeping
            # external lifetime totals out of site rankings and public queries.
            def ranked():
                stats = social.summary()
                keys = [k for k in stats if k not in hidden]
                def cards(keys):
                    return [dict(c["raw"], **stats[k]) for k in keys if (c := fmp.catalog().lookup(k))]
                popular = sorted((k for k in keys if stats[k]["views"]), key=lambda k: -stats[k]["views"])
                rated = sorted((k for k in keys if stats[k]["rating_count"]),
                               key=lambda k: (-stats[k]["rating_average"], -stats[k]["rating_count"]))
                return {"popular": cards(popular[:12]), "rated": cards(rated[:6])}
            ranking = await asyncio.to_thread(ranked)
        return private.private({"data": {"items": items, **ranking, "feed_snapshot": result["snapshot"],
            "params": {"pagination": {"currentPage": page, "totalItemsPerPage": limit,
            "totalItems": result["total"], "totalPages": result["pages"]}}}})
    except (OSError, ValueError, CatalogPreparing):
        raise HTTPException(503, "Catalog unavailable") from None


@router.get("/genres")
def genres():
    return private.private(fmp.catalog().genres())


@router.get("/detail/{book}")
async def detail(request: Request, book: str):
    source.refresh_recent()
    row = await source.detail(book)
    stats = await asyncio.to_thread(social.activity, request.state.api_user["id"], book)
    return private.private({**row, **stats})


@router.get("/chapter/{token}")
async def chapter(token: str):
    source.refresh_recent()
    return private.private(await source.chapter(token))


def _record(request, book, data):
    stats = social.activity(request.state.api_user["id"], book, data)
    return private.private(stats)


@router.post("/rating/{book}")
def rating(request: Request, book: str, data: social.Rating):
    return _record(request, book, data)


@router.post("/view/{book}")
def view(request: Request, book: str, data: social.ReadView):
    return _record(request, book, data)


@router.get("/history")
def history(request: Request, book: str = ""):
    return private.private(social.history(request.state.api_user["id"], book))


@router.post("/history")
def edit_history(request: Request, data: Progress):
    return private.private(social.save_progress(request.state.api_user["id"], data))


@router.delete("/history")
def remove_history(request: Request, book: str):
    return private.private(social.remove_history(request.state.api_user["id"], book))


@router.get("/comments/{book}")
def comments(request: Request, book: str, chapter_id: str = "", page: int = Query(1, ge=1, le=100000)):
    return private.private(social.list_comments(request.state.api_user["id"], book, chapter_id, page))


@router.post("/comments/{book}")
def manage_comment(request: Request, book: str, data: CommentAction):
    return private.private(social.comment_action(request.state.api_user, book, data))


def _prefs(request, **kwargs):
    return private._preferences(request.state.api_user["id"], fmp=True, **kwargs)


@router.get("/preferences")
def preferences(request: Request):
    return private.private(private._choices(_prefs(request)))


@router.post("/preferences")
def change_preferences(request: Request, action: dict):
    return private.private(private._choices(_prefs(request, action=action)))


@router.get("/updates")
async def updates(request: Request):
    current = await asyncio.to_thread(_prefs, request)
    now = time.time()
    due = sorted((r for r in current["follow"] if now - r.get("checked", 0) >= 30),
                 key=lambda r: r.get("checked", 0))[:3]

    async def check(row):
        try:
            detail_row = await source.detail(row["book"])
            # An outage can hide the followed head. Never rewind it or emit
            # duplicate notifications when the complete chapter list returns.
            chapters = [] if detail_row.get("cached_only") else detail_row["chapters"]
        except HTTPException:
            chapters = []
        return row["book"], (row.get("head"), chapters, now)

    if due:
        source.refresh_recent()
        results = dict(await asyncio.gather(*(check(row) for row in due)))
        current = await asyncio.to_thread(_prefs, request, results=results)
    return private.private(current.get("alerts", []))


@router.post("/updates")
def change_alerts(request: Request, action: dict):
    if action.get("op") not in ("read", "delete") or not isinstance(action.get("id"), str):
        raise HTTPException(422)
    return private.private(_prefs(request, alert=action).get("alerts", []))
