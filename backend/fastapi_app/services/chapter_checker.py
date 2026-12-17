"""
Background job: Check followed manga for new chapters and create notifications.
Runs periodically via FastAPI lifespan.
"""
import asyncio
import logging
import json
import re
import time
from datetime import datetime, timezone
from fastapi_app.services import truyenqq_service, mangadex_service
from fastapi_app.dependencies import get_supabase_admin

logger = logging.getLogger(__name__)

CHECK_INTERVAL = 600  # Check every 10 minutes


async def _check_new_chapters():
    """
    For each unique manga_slug in follows table:
    1. Fetch new Vietnamese releases from the matching source
    2. Compare with last known chapter stored in manga_chapter_cache
    3. If new chapter found, create notifications for all followers
    """
    try:
        db = get_supabase_admin()

        # Get all unique followed manga slugs
        follows_result = await asyncio.to_thread(
            lambda: db.table("follows").select("manga_slug, manga_title").execute())
        if not follows_result.data:
            return

        # Deduplicate slugs
        seen = set()
        manga_list = []
        for f in follows_result.data:
            slug = f["manga_slug"]
            if slug not in seen:
                seen.add(slug)
                manga_list.append({"slug": slug, "title": f.get("manga_title", slug)})

        logger.info(f"[ChapterCheck] Checking {len(manga_list)} followed manga...")

        by_id = {}
        for manga in manga_list:
            match = _MDX.fullmatch(manga["slug"])
            if match:
                by_id.setdefault(match[1].lower(), []).append(manga)
        if by_id:
            try:
                await _check_mangadex(db, by_id)
            except Exception as error:
                logger.warning("MangaDex notifications deferred (%s)", type(error).__name__)

        for manga in manga_list:
            if _MDX.fullmatch(manga["slug"]):
                continue
            try:
                await _check_single_manga(db, manga["slug"], manga["title"])
            except Exception as e:
                logger.debug(f"[ChapterCheck] Error checking {manga['slug']}: {e}")

            # Delay between API calls to be polite
            await asyncio.sleep(0.5)

    except Exception as e:
        logger.error(f"[ChapterCheck] Fatal error: {e}")


_MDX = re.compile(r"(?:(?:mdx-|mangadex[-:]))?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})", re.I)


def _notify_mangadex(db, slug, title, releases):
    followers = db.table("follows").select("user_id,created_at").eq("manga_slug", slug).execute().data
    if not followers:
        return
    ids = [row["user_id"] for row in followers]
    settings = db.table("user_settings").select("user_id,notify_new_chapter").in_("user_id", ids).execute().data
    muted = {row["user_id"] for row in settings if row.get("notify_new_chapter") is False}
    sent = db.table("notifications").select("user_id,chapter_id").eq("type", "new_chapter").in_(
        "chapter_id", [r["id"] for r in releases]).execute().data
    seen = {(row["user_id"], row["chapter_id"]) for row in sent}
    pending = []
    for row in reversed(releases):
        attrs = row["attributes"]
        label = str(attrs.get("chapter") or attrs.get("title") or "").strip()
        for follower in followers:
            uid = follower["user_id"]
            if uid in muted or (uid, row["id"]) in seen:
                continue
            since = follower.get("created_at")
            if since and datetime.fromisoformat(attrs["readableAt"]) <= datetime.fromisoformat(since):
                continue
            pending.append(dict(user_id=uid, type="new_chapter", title=f"Chương mới: {title}"[:255],
                                message=f"Chương {label} đã được cập nhật!" if label else "Đã có chương mới!",
                                manga_slug=slug, chapter_id=row["id"], is_read=False))
            seen.add((uid, row["id"]))
    if pending:
        db.table("notifications").insert(pending).execute()


async def _check_mangadex(db, by_id):
    """One shared Vietnamese release window for all followed IDs."""
    from fastapi_app.services.cache_service import cache
    key = "notifications:mangadex:vi:v1"
    if not await asyncio.to_thread(cache.add, key + ":checking", "1", 120):
        return
    raw = await asyncio.to_thread(cache.get, "catalog:probe:mangadex")
    payload = json.loads(raw) if raw else await mangadex_service._request_json("/chapter", {
        "translatedLanguage[]": "vi", "order[readableAt]": "desc", "limit": 100,
        "contentRating[]": ["safe", "suggestive", "erotica", "pornographic"],
    })
    releases = [row for row in payload.get("data") or [] if row.get("id")
                and (row.get("attributes") or {}).get("translatedLanguage") == "vi"
                and row["attributes"].get("readableAt")]
    if not releases:
        return
    previous = await asyncio.to_thread(cache.get, key)
    cursor = json.loads(previous) if previous else {"time": time.time() - CHECK_INTERVAL, "ids": []}
    groups = {}
    latest = cursor["time"]
    ids = set(cursor["ids"])
    for row in releases:
        stamp = datetime.fromisoformat(row["attributes"]["readableAt"]).timestamp()
        if stamp < cursor["time"] or row["id"] in cursor["ids"] or stamp > time.time():
            continue
        if stamp > latest:
            latest, ids = stamp, set()
        if stamp == latest:
            ids.add(row["id"])
        book = mangadex_service._extract_manga_id_from_chapter(row)
        if book in by_id:
            groups.setdefault(book, []).append(row)
    for book, entries in groups.items():
        for manga in by_id[book]:
            await asyncio.to_thread(_notify_mangadex, db, manga["slug"], manga["title"], entries)
    # Commit only after successful inserts. Retries deduplicate by account and release.
    await asyncio.to_thread(cache.set, key, json.dumps({"time": latest, "ids": sorted(ids)}), 86400 * 30)


async def _check_single_manga(db, manga_slug: str, manga_title: str):
    """Check a single manga for new chapters."""
    mdx = _MDX.fullmatch(manga_slug)
    if mdx:
        return await _check_mangadex(db, {mdx[1].lower(): [{"slug": manga_slug, "title": manga_title}]})
    # Get manga detail from TruyenQQ
    detail = await truyenqq_service.get_manga_detail(manga_slug)
    if not detail or detail.get("status") == "error":
        return

    # Extract latest chapter info
    item = detail.get("data", {}).get("item", {})
    if not item:
        return

    chapters = item.get("chapters", [])
    if not chapters or not chapters[0].get("server_data"):
        return

    server_data = chapters[0]["server_data"]
    if not server_data:
        return

    # Get the latest chapter
    latest = server_data[0]  # First item is usually the latest
    latest_chapter_name = latest.get("chapter_name", "")
    latest_chapter_api = latest.get("chapter_api_data", "")

    # Extract chapter_id from API URL
    chapter_id = latest_chapter_api.split("/")[-1] if latest_chapter_api else ""

    if not chapter_id or not latest_chapter_name:
        return

    # Check if we already notified about this chapter
    # Use a simple cache key to track last known chapter per manga
    cache_key = f"last_chapter:truyenqq:{manga_slug}"
    from fastapi_app.services.cache_service import cache
    last_known = await asyncio.to_thread(cache.get, cache_key)

    if last_known == chapter_id:
        return  # Already notified

    # If this is the first time tracking, just store and skip notification
    if last_known is None:
        await asyncio.to_thread(cache.set, cache_key, chapter_id, 86400 * 7)  # Store for 7 days
        return

    # New chapter found! Create notifications for all followers
    logger.info(f"[ChapterCheck] New chapter for {manga_slug}: Ch.{latest_chapter_name}")

    # Get all users following this manga
    followers = await asyncio.to_thread(lambda: db.table("follows").select("user_id").eq(
        "manga_slug", manga_slug
    ).execute())

    if not followers.data:
        await asyncio.to_thread(cache.set, cache_key, chapter_id, 86400 * 7)
        return

    # Create notification for each follower
    notifications = []
    for follower in followers.data:
        notifications.append({
            "user_id": follower["user_id"],
            "type": "new_chapter",
            "title": f"Chương mới: {manga_title}",
            "message": f"Chương {latest_chapter_name} đã được cập nhật!",
            "manga_slug": manga_slug,
            "chapter_id": chapter_id,
            "is_read": False,
        })

    # Batch insert notifications
    if notifications:
        try:
            await asyncio.to_thread(lambda: db.table("notifications").insert(notifications).execute())
            logger.info(
                f"[ChapterCheck] Created {len(notifications)} notifications "
                f"for {manga_slug} Ch.{latest_chapter_name}"
            )
        except Exception as e:
            logger.error(f"[ChapterCheck] Failed to insert notifications: {e}")
            return

    # Update last known chapter
    await asyncio.to_thread(cache.set, cache_key, chapter_id, 86400 * 7)


async def chapter_check_loop():
    """Background loop that periodically checks for new chapters."""
    logger.info("[ChapterCheck] Starting background chapter check loop...")
    # Wait a bit before first check to let the server start
    await asyncio.sleep(30)

    while True:
        try:
            await _check_new_chapters()
        except Exception as e:
            logger.error(f"[ChapterCheck] Loop error: {e}")

        await asyncio.sleep(CHECK_INTERVAL)
