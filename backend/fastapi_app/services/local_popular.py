"""Page the QQ catalog, promoting verified local rankings without a full crawl."""
import asyncio
import copy
import logging
import math
import hashlib
import json
import inspect
import time
from functools import lru_cache
from uuid import uuid4

from serverless_runtime import create_task

from fastapi import HTTPException

from fastapi_app.services import card_metadata, truyenqq_service
from fastapi_app.services.catalog_visibility import legacy_qq_identifier, published_uploads, remember_matches
from fastapi_app.services.request_coalescing import coalesce_reads
from fastapi_app.services.truyenqq_recovery import failure_hints, source_matches, surface_stale_hints

logger = logging.getLogger(__name__)
SOURCE_WAIT_SECONDS = 30.0
SOURCE_REFRESH_SECONDS = 26.0
SNAPSHOT_TTL = 90
SOURCE_SIZE_KEY = "qq:browse-source-size:v1"


_local_layout = (0.0, None)


def _cached_source_size():
    global _local_layout
    value = card_metadata._read(SOURCE_SIZE_KEY)
    size = value.get("size") if isinstance(value, dict) else None
    if type(size) is int and 1 <= size <= 96:
        _local_layout = (time.monotonic() + SNAPSHOT_TTL, size)
        return size
    return None


def _remember_source_size(payload, number):
    global _local_layout
    if number != 1:
        return
    pagination = ((payload.get("data") or {}).get("params") or {}).get("pagination") or {}
    size, pages = pagination.get("totalItemsPerPage"), pagination.get("totalPages")
    # A short, single-page genre result must never shrink the native page size.
    if type(size) is int and 1 <= size <= 96 and isinstance(pages, int) and pages > 1:
        _local_layout = (time.monotonic() + SNAPSHOT_TTL, size)
        card_metadata.cache.set(SOURCE_SIZE_KEY, json.dumps({"size": size}), ttl=86400)


def _frozen(key, value=None):
    existing = card_metadata._read(key)
    if isinstance(existing, dict):
        return existing
    if value is None:
        return None
    # First writer wins across concurrent Vercel instances, too.
    if card_metadata.cache.add(key, json.dumps(value, ensure_ascii=False), ttl=SNAPSHOT_TTL):
        return value
    return card_metadata._read(key) or value


def _indexed_latest(source_key, number, *, activate=False):
    """Continue a known latest feed from already indexed public QQ cards."""
    from fastapi_app.services import mixed_browse

    active_key = source_key + ":continuation"
    active = _frozen(active_key)
    if not active and not activate:
        return None
    header = (_frozen(f"{source_key}:source:1") or {}).get("data") or {}
    pagination = (header.get("params") or {}).get("pagination") or {}
    head = [item["slug"] for item in header.get("items", [])]
    size = pagination.get("totalItemsPerPage")
    if not head or size != len(head) or not 1 <= size <= 96 or number > pagination.get("totalPages", 1):
        return None
    fingerprint = hashlib.sha256(json.dumps(head).encode()).hexdigest()
    catalog = mixed_browse.store()
    if active is None:
        if (number - 1) * size > 4096 or not catalog.version("truyenqq"):
            return None
        # Preserve the live pages already served. Anchor the continuation at
        # the first missing native page, even when jumping into the feed.
        prefix = list(head)
        for n in range(2, number):
            data = (_frozen(f"{source_key}:source:{n}") or {}).get("data") or {}
            if len(data.get("items", [])) != size:
                break
            prefix.extend(item["slug"] for item in data["items"])
        with catalog.connection() as db:
            recent = [row[0] for row in db.execute(
                "SELECT id FROM cards WHERE source='truyenqq' AND updated>0 "
                "AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY updated DESC,id LIMIT 4096",
                (json.dumps(prefix),))]
        first = len(prefix) // size + 1
        if (number - first + 1) * size > len(recent):
            return None
        order_key = source_key + ":order:" + uuid4().hex
        _frozen(order_key, {"ids": recent})
        active = _frozen(active_key, {"first": first, "head": fingerprint, "order": order_key})
    if active["head"] != fingerprint or number < active["first"]:
        return None
    snapshot = _frozen(active["order"])
    if not snapshot:
        return None
    start = (number - active["first"]) * size
    ids = snapshot["ids"][start:start + size]
    if len(ids) != size:
        return None
    cards = catalog.cards("truyenqq", ids)
    items, hints = [], {}
    for slug in ids:
        card = cards.get(slug)
        if not card or not card.get("raw"):
            return None
        item = truyenqq_service._item(card["raw"], card.get("observed"), cover_hints=hints)
        if item.get("slug") != slug:
            return None
        if card.get("mature"):
            item["content_rating"] = "mature"
        items.append(item)
    if hints:
        truyenqq_service._store_cover_hints(hints)
    return {"data": {"items": items, "source": "truyenqq", "indexed_latest": True,
                     "params": {"pagination": {**pagination, "currentPage": number}}}}


@surface_stale_hints
@coalesce_reads(scope=truyenqq_service._source_job_scope)
async def _source_page(genres, status, number, snapshot_key, source_sort="views_desc"):
    key = f"{snapshot_key}:source:{number}"
    latest = source_sort == "updated_desc" and not genres and not status and number > 1
    previous = await asyncio.to_thread(_frozen, key)
    data = previous.get('data') or {} if previous else {}
    recovered = source_matches(data.get('source_url')) or source_matches(
        (data.get('source_stale') or {}).get('X-TruyenQQ-Source-Path'))
    if previous is not None and not recovered:
        return previous
    if latest and not recovered:
        try:
            indexed = await asyncio.to_thread(_indexed_latest, snapshot_key, number)
            if indexed:
                return await asyncio.to_thread(_frozen, key, indexed)
        except Exception as index_error:
            logger.warning("QQ continuation unavailable (%s)", type(index_error).__name__)
    try:
        value = await truyenqq_service.get_filtered(genres=list(genres), page=number,
            sort=source_sort, status=status or None, overlay_latest=False,
            background_refresh=source_sort != "views_desc", refresh_timeout=SOURCE_REFRESH_SECONDS)
    except HTTPException as error:
        if (not latest or recovered
                or error.status_code < 500 or (error.headers or {}).get("X-TruyenQQ-Error") != "http-403"):
            raise
        try:
            value = await asyncio.to_thread(_indexed_latest, snapshot_key, number, activate=True)
        except Exception as index_error:
            logger.warning("QQ index unavailable (%s)", type(index_error).__name__)
            value = None
        if value is None:
            raise
    await asyncio.to_thread(_remember_source_size, value, number)
    if recovered:
        # Replace only this public source page after a verified handoff; keep
        # ranking slots and pagination stable for the other pages.
        await asyncio.to_thread(card_metadata.cache.set, key, json.dumps(value, ensure_ascii=False), ttl=SNAPSHOT_TTL)
        return value
    return await asyncio.to_thread(_frozen, key, value)


def _cached_labels(identifiers):
    values = card_metadata.cache.get_many(
        [key for identifier in identifiers for key in card_metadata.metadata_keys(identifier)])
    return {identifier: item for identifier in identifiers
            if (item := card_metadata.cached_metadata(identifier, values)) and item.get("source") == "truyenqq"}


def _source_window(rows, page, limit, source_size):
    uploads = sum(row.get("source") == "uploaded" for row in rows)
    prefix_size = len(rows) - uploads
    offset = (page - 1) * limit
    start = max(prefix_size, offset - uploads)
    end = max(start, offset + limit - uploads)
    prefix = set(range(1, math.ceil(prefix_size / source_size) + 1))
    requested = set(range(start // source_size + 1, math.ceil(end / source_size) + 1))
    return uploads, start, end, prefix, requested


def _page_losses(key, through, size):
    # One cache read, never a walk of the upstream catalogue on a deep jump.
    keys = [f"{key}:{n}" for n in range(1, min(through, 1024) + 1)]
    values = card_metadata.cache.get_many(keys) if keys else {}
    return {n: int(value) for n, name in enumerate(keys, 1)
            if (value := values.get(name)) and str(value).isdigit() and 0 < int(value) <= size}


@lru_cache(maxsize=4096)
def _mature_card(rating, categories, title, description):
    # Cache only the classification of immutable public fields. Account
    # preferences and the current moderation list are checked on every read.
    from fastapi_app.routers import manga

    if manga._is_mature_metadata(rating, list(categories), []):
        return True
    for value in (title, description):
        if not value:
            continue
        text = manga._normalize_loose_text(value)
        if any(term in text for term in manga._MATURE_TERMS if term != "18"):
            return True
        if any(term in text for term in ("explicit", "nguoi lon", "noi dung nhay cam", "tinh duc",
                                         "truong thanh", "18 plus", "18plus", "r18", "r-18")):
            return True
        if "18+" in value or "+18" in value:
            return True
    return False


def _card_allowed(item, manga, show_mature, hidden, genres=(), status=""):
    if not item or not item.get("slug"):
        return False
    if genres or status:
        if not manga._otruyen_item_matches_filters(item, required_genres=set(genres), status_value=status,
                                                   show_mature=show_mature, hidden=hidden):
            return False
    elif hidden and manga._hidden_reason_for_slug(hidden, item["slug"]):
        return False
    if show_mature:
        return True
    if any(key in item and str(item[key]).lower() == "true" for key in ("adult", "isAdult", "is_mature", "isMature")):
        return False
    categories = tuple(str(value) for value in item.get("category") or [])
    return not _mature_card(str(item.get("content_rating") or item.get("contentRating") or ""),
                            categories, str(item.get("name") or ""), str(item.get("content") or ""))


async def qq_popular(*, page, limit, genres, status, show_mature, hidden, db, http_response=None, sort="popular"):
    from fastapi_app.routers import manga

    source_sort = {"popular": "views_desc", "newest": "created_desc", "oldest": "created_asc"}.get(sort, "updated_desc")
    revision = await asyncio.to_thread(card_metadata.cache.get, 'catalog:source-version:truyenqq')
    revision = revision if isinstance(revision, str) else ''
    # Public source pages are identical across moderation/maturity/rating
    # selections. Share their cache rather than fetching each variant again.
    source_key = "qq:browse-source:v1:" + hashlib.sha256(json.dumps(
        [source_sort, sorted(genres), status, revision], sort_keys=True).encode()).hexdigest()
    async def source(number):
        read = (_source_page(tuple(genres), status, number, source_key) if source_sort == "views_desc"
                else _source_page(tuple(genres), status, number, source_key, source_sort))
        return await asyncio.wait_for(read, SOURCE_WAIT_SECONDS)

    known_source_size = None
    if sort not in {"popular", "rating"} and page > 1:
        expires, size = _local_layout
        known_source_size = size if time.monotonic() < expires else await asyncio.to_thread(_cached_source_size)
    initial_number = ((page - 1) * limit // known_source_size + 1) if known_source_size else 1
    # Start the source before moderation, DB ranking or saved-title hydration.
    # Moderation still completes before a single card can be returned.
    first_source_task = create_task(source(initial_number))
    first_source_task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
    if inspect.isawaitable(hidden):
        hidden = await hidden

    # Reading another chapter must not invalidate every source-page read while
    # a client is waiting for this ranking snapshot to finish.
    snapshot_key = "qq:browse:v7:" + hashlib.sha256(json.dumps(
        [sort, sorted(genres), status, show_mature, hidden], sort_keys=True).encode()).hexdigest()
    snapshot = await asyncio.to_thread(_frozen, snapshot_key + ":ranking")
    rating_rows, lookup = {}, {}
    # A frozen ranking already contains the verified rows and their order.
    # Later pages must not wait for a database lookup whose result cannot
    # change that snapshot. A changed filter/moderation key or expired snapshot
    # still takes the normal ranking read below.
    if snapshot is None:
        if sort == "rating":
            from fastapi_app.routers import ratings
            rated = await asyncio.to_thread(_frozen, "qq:browse:ratings:v1")
            if rated is None:
                rated = await ratings.get_top_rated_manga(limit=120, db=db)
                rated = await asyncio.to_thread(_frozen, "qq:browse:ratings:v1", rated)
            rating_rows = {item["manga_slug"]: item for item in rated.get("items", [])}
            lookup = {slug: len(rating_rows) - index for index, slug in enumerate(rating_rows)}
        elif sort == "popular":
            lookup = await asyncio.to_thread(manga._fetch_local_views_lookup, db)
    aliases = [slug for slug, views in lookup.items() if views > 0
               and not manga._extract_mangadex_id(slug) and not manga._is_invalid_manga_slug(slug)
               and not manga._hidden_reason_for_slug(hidden, slug)]
    labels = {}
    if aliases and snapshot is None:
        async def resolve(group):
            verified = await asyncio.to_thread(_cached_labels, group)
            unknown = [identifier for identifier in group if identifier not in verified]
            if not unknown:
                return verified
            try:
                uploaded = await published_uploads(db, unknown)
            except HTTPException as error:
                if error.status_code != 503:
                    raise
                logger.warning("QQ popularity publication check deferred status=503")
                return verified
            # Unverified OTruyen aliases stay outside the public catalog.
            # Saved-library hydration can still resolve their exact titles and
            # warm shared labels without holding every browse request.
            external = [identifier for identifier in unknown
                        if identifier not in uploaded and not legacy_qq_identifier(identifier)]
            return {**verified, **uploaded, **(await card_metadata.get_many(external, source_timeout=2.0) if external else {})}
        batches = await asyncio.gather(*(resolve(aliases[i:i + 48])
                                        for i in range(0, len(aliases), 48)))
        for batch in batches:
            labels.update(batch)
        await asyncio.to_thread(remember_matches, {key: item for key, item in labels.items()
                                                  if not item or item.get("source") != "uploaded"})

    def build_ranking():
        ranked, excluded = {}, set()
        for alias, label in labels.items():
            if not label or label.get("source") not in {"truyenqq", "uploaded"}:
                continue
            slug = label["slug"]
            excluded.add(slug)
            if manga._hidden_reason_for_slug(hidden, slug):
                continue
            item = {"slug": slug, "id": slug, "source": label["source"], "name": label["title"],
                    "thumb_url": label.get("cover_url", ""), "status": label.get("status", "ongoing"),
                    "category": [{"name": name, "slug": manga._slugify_loose(name)} for name in label.get("genres", [])],
                    "chaptersLatest": label.get("chapters_latest", []), "content_rating": label.get("content_rating", ""),
                    "views": lookup[alias] if sort == "popular" else 0,
                    "view_count": lookup[alias] if sort == "popular" else 0,
                    "local_view_count": lookup[alias] if sort == "popular" else 0}
            if sort == "rating":
                rating = rating_rows[alias]
                item.update(rating_average=rating["average"], rating_count=rating["count"],
                            rating_weighted_score=rating.get("weighted_score", 0))
            if not _card_allowed(item, manga, show_mature, hidden, genres, status):
                continue
            existing = ranked.get(slug)
            if existing and sort == "popular":
                existing["views"] += lookup[alias]
                existing["view_count"] = existing["local_view_count"] = existing["views"]
            elif existing is None:
                ranked[slug] = item
        if sort == "rating":
            # The ratings service already applies the same weighted score and
            # alias de-duplication as the public rating list.
            priority = {labels[alias]["slug"]: value for alias, value in reversed(list(lookup.items()))
                        if labels.get(alias)}
            return sorted(ranked.values(), key=lambda row: (-priority[row["slug"]], row["slug"])), excluded
        return sorted(ranked.values(), key=lambda row: (-row["views"], row["slug"])), excluded

    def native_pending():
        unresolved = [slug for slug in aliases if slug not in labels and not legacy_qq_identifier(slug)]
        # A failed read has finished; it is not an ongoing job. Keep verified
        # titles without telling the browser to poll a permanent failure forever.
        return card_metadata.has_pending_reads(unresolved)

    offset = (page - 1) * limit
    rows, excluded = (snapshot["rows"], set(snapshot["excluded"])) if snapshot else build_ranking()
    pending = native_pending() if snapshot is None else False

    async def freeze_ranking():
        nonlocal snapshot, rows, excluded
        if not pending and snapshot is None:
            pagination = ((first_source_page.get('data') or {}).get('params') or {}).get('pagination') or {}
            layout = {'key': source_key, 'generation': uuid4().hex,
                      'size': manga._safe_int(pagination.get('totalItemsPerPage')),
                      'pages': manga._otruyen_payload_total_pages(first_source_page)}
            snapshot = await asyncio.to_thread(_frozen, snapshot_key + ":ranking",
                                               {"rows": rows, "excluded": sorted(excluded), 'source_layout': layout})
            rows, excluded = snapshot["rows"], set(snapshot["excluded"])

    def response(items, *, refreshing=False, total=None, pages=None, source_error=None):
        data = {"items": items, "ranking_pending": refreshing, "params": {"pagination": {
            "currentPage": page, "totalItemsPerPage": limit, "totalItems": total,
            "totalPages": pages or max(page + int(len(items) == limit), math.ceil(len(rows) / limit), 1)}}}
        if source_error is not None:
            headers = (source_error.headers or {}) if isinstance(source_error, HTTPException) else {}
            # Partial success must keep the same browser recovery hints as an
            # HTTP error. Otherwise a 200 response with only the local prefix
            # silently prevents the existing relay recovery from ever running.
            if http_response is not None:
                http_response.headers.update(headers)
            data["source_error"] = {
                "status": source_error.status_code if isinstance(source_error, HTTPException) else 504,
                "code": headers.get("X-TruyenQQ-Error", "timeout" if isinstance(source_error, asyncio.TimeoutError) else "source-error"),
            }
        return {"data": data}

    source_tasks = {initial_number: first_source_task}
    layout = (snapshot or {}).get('source_layout') or {}
    if (sort != 'rating' and len(rows[offset:offset + limit]) < limit
            and layout.get('key') == source_key
            and type(layout.get('size')) is int and 1 <= layout['size'] <= 96
            and type(layout.get('pages')) is int and layout['pages'] > 0):
        # Reuse the measured layout from this exact source/filter/revision.
        # Start only the prefix and target pages the response already needs;
        # no adjacent-page speculation or extra source reads are introduced.
        _, _, _, prefix, requested = _source_window(rows, page, limit, layout['size'])
        for number in sorted((prefix | requested) - {initial_number}):
            if number <= layout['pages']:
                source_tasks[number] = create_task(source(number))
    if initial_number == 1 and limit == 42 and page > 1 and len(rows) < offset + limit:
        # Older callers can still request native-sized pages. The 24-title UI
        # uses the measured source size below, never an assumed page size.
        source_tasks[page] = create_task(source(page))
    for task in source_tasks.values():
        task.add_done_callback(lambda done: None if done.cancelled() else done.exception())

    try:
        first_source_page = await source_tasks[initial_number]
    except asyncio.TimeoutError as error:
        if not rows[offset:offset + limit]:
            raise HTTPException(504, "TruyenQQ phản hồi quá chậm, vui lòng thử lại.",
                                headers={"X-TruyenQQ-Error": "timeout", "Cache-Control": "no-store"}) from error
        return response(rows[offset:offset + limit], refreshing=True, source_error=error)
    except HTTPException as error:
        if not rows[offset:offset + limit]:
            raise
        logger.warning("QQ popularity filler failed page=1 status=%s reason=%s", error.status_code,
                       (error.headers or {}).get("X-TruyenQQ-Error", "source-error"))
        return response(rows[offset:offset + limit], refreshing=True, source_error=error)

    # One normal listing warms exact QQ slug/stem matches in a batch.
    if snapshot is None:
        labels.update(await asyncio.to_thread(_cached_labels, aliases))
        rows, excluded = build_ranking()
        pending = native_pending()
    await freeze_ranking()
    selected = rows[offset:offset + limit]
    # Promote the local ranking by swapping catalog slots, rather than
    # removing rows then scanning from page 1 to count the remaining titles.
    # Each displaced zero-view title replaces exactly one promoted title in
    # that title's original slot. Random access needs only the small prefix
    # and the requested source page(s), independent of the target page number.
    pagination = ((first_source_page.get("data") or {}).get("params") or {}).get("pagination") or {}
    source_size = known_source_size or max(1, manga._safe_int(pagination.get("totalItemsPerPage"))
                      or len((first_source_page.get("data") or {}).get("items") or []) or limit)
    source_pages = max(1, manga._otruyen_payload_total_pages(first_source_page))
    total = pagination.get("totalItems")
    source_total = manga._safe_int(total) if total is not None else source_pages * source_size
    uploads = sum(row.get("source") == "uploaded" for row in rows)
    total_items = source_total + uploads
    if sort == "rating":
        from fastapi_app.services import qq_rating
        def visible_rating(item):
            return _card_allowed(item, manga, show_mature, hidden)
        selected, source_error, exact = await qq_rating.page(number=page, limit=limit, ranked=rows,
            first=first_source_page, source=source, visible=visible_rating, snapshot_key=snapshot_key,
            source_pages=source_pages, total_bound=total_items + len(rows))
        return response(selected, refreshing=pending or source_error is not None,
            total=exact if exact is not None else total_items if total is not None else None,
            pages=max(1, math.ceil((exact if exact is not None else total_items) / limit)), source_error=source_error)
    if len(selected) == limit:
        return response(selected, refreshing=pending, total=total_items if total is not None else None,
                        pages=max(1, math.ceil(total_items / limit)))
    native_rows = [row for row in rows if row.get("source") != "uploaded"]
    prefix_size = len(native_rows)
    _, start, end, prefix_pages, _ = _source_window(rows, page, limit, source_size)
    # Translate visible offsets to the native pages using the known gaps.
    # No new upstream reads for intervening pages on a random jump.
    generation = ((snapshot or {}).get("source_layout") or {}).get("generation")
    epoch = hashlib.sha256(json.dumps([generation, snapshot_key, source_key, source_size, source_pages,
        [row["slug"] for row in rows]]).encode()).hexdigest()[:32]
    loss_key = f"qq:loss:v1:{epoch}"
    first = start // source_size + 1
    losses = await asyncio.to_thread(_page_losses, loss_key, min(first + 16, source_pages), source_size) if first > 1 else {}
    skipped = sum(count for number, count in losses.items() if number < first)
    while first <= source_pages and first * source_size - skipped - losses.get(first, 0) <= start:
        skipped += losses.get(first, 0)
        first += 1
    requested_pages = set(range(first, math.ceil((end + skipped) / source_size) + 1))
    numbers = sorted((prefix_pages | requested_pages) - {initial_number})
    numbers = [number for number in numbers if number <= source_pages]
    payloads = {initial_number: first_source_page}
    source_failure = None
    failed_paths = []
    results = await asyncio.gather(*(source_tasks[number] if number in source_tasks else source(number)
                                     for number in numbers), return_exceptions=True)
    for number, value in zip(numbers, results):
        if isinstance(value, (asyncio.TimeoutError, HTTPException)):
            pending = True
            source_failure = value
            path = failure_hints(value).get('X-TruyenQQ-Source-Path')
            if path and path not in failed_paths:
                failed_paths.append(path)
            logger.warning("QQ popular source failed page=%d status=%s reason=%s", number,
                           value.status_code if isinstance(value, HTTPException) else 504,
                           (value.headers or {}).get("X-TruyenQQ-Error", "source-error")
                           if isinstance(value, HTTPException) else "timeout")
        elif isinstance(value, BaseException):
            raise value
        else:
            payloads[number] = value

    if isinstance(source_failure, HTTPException) and failure_hints(source_failure) and len(failed_paths) > 1:
        # The browser already has a two-source recovery budget. Tell it the
        # exact failed reads so those same two fills can overlap, without
        # guessing adjacent pages or expanding the request budget.
        primary = source_failure.headers['X-TruyenQQ-Source-Path']
        paths = [primary, *(path for path in failed_paths if path != primary)][:2]
        source_failure = HTTPException(source_failure.status_code, source_failure.detail, headers={
            **source_failure.headers, 'X-TruyenQQ-Source-Paths': json.dumps(paths, separators=(',', ':'))})

    def visible(item):
        # These cards already came from the source's genre/status query. QQ
        # often omits those labels on listing cards; re-applying the local
        # metadata filter would discard an otherwise valid filtered page.
        # Local promoted titles were checked against the full filters above.
        return _card_allowed(item, manga, show_mature, hidden)

    def require_page_data():
        if not selected and source_failure is not None:
            if isinstance(source_failure, HTTPException):
                raise source_failure
            raise HTTPException(504, "TruyenQQ phản hồi quá chậm, vui lòng thử lại.",
                                headers={"X-TruyenQQ-Error": "timeout", "Cache-Control": "no-store"}) from source_failure

    prefix = []
    for number in sorted(prefix_pages):
        if number not in payloads:
            # An incomplete swap plan could repeat or lose displaced titles.
            require_page_data()
            return response(selected, refreshing=True, source_error=source_failure)
        prefix.extend((payloads[number].get("data") or {}).get("items") or [])
    prefix = prefix[:prefix_size]
    prefix_ids = {item.get("slug") for item in prefix}
    ranked_ids = {row["slug"] for row in native_rows}
    displaced = [item if visible(item) else None for item in prefix if item.get("slug") not in ranked_ids]
    promoted = [row["slug"] for row in native_rows if row["slug"] not in prefix_ids]
    replacements = dict(zip(promoted, displaced))
    writes = {}
    seen = set(ranked_ids)

    def compact(number, payload):
        cards = []
        raw = (payload.get("data") or {}).get("items") or []
        reserved = min(source_size, max(0, prefix_size - (number - 1) * source_size))
        for original in raw[reserved:]:
            slug = original.get("slug")
            item = replacements.get(slug) if slug in ranked_ids else original
            if not item or item.get("slug") in seen or not visible(item):
                continue
            seen.add(item["slug"])
            cards.append(item)
        capacity = len(raw) if number == source_pages else source_size
        lost = max(0, capacity - reserved - len(cards))
        if lost != losses.get(number, 0):
            writes[f"{loss_key}:{number}"] = str(lost)
        losses[number] = lost
        return cards

    # Count gaps in the already loaded prefix on a cold jump, without
    # fetching or rechecking the intervening native pages.
    for number in sorted(payloads):
        if number < first and number * source_size > prefix_size:
            compact(number, payloads[number])
            seen = set(ranked_ids)
    position = max(prefix_size, (first - 1) * source_size) - sum(
        lost for n, lost in losses.items() if n < first)
    number = first
    extra_reads = 0
    extra_deadline = time.monotonic() + 0.35
    while number <= source_pages and position < end:
        if number not in payloads:
            if number in requested_pages or source_failure is not None:
                break
            # Only cross a further source boundary when the visible page
            # actually needs it. Never fan out on a blocked or empty feed.
            if extra_reads >= 2:
                break
            extra_reads += 1
            try:
                # A slow optional fill must not hold the visible cards for
                # the normal 30-second upstream timeout.
                payloads[number] = await asyncio.wait_for(source(number), max(0, extra_deadline - time.monotonic()))
            except (asyncio.TimeoutError, HTTPException) as error:
                source_failure, pending = error, True
                break
        cards = compact(number, payloads[number])
        for original in cards[max(0, start - position):end - position]:
            item = copy.deepcopy(original)
            item.update(views=0, view_count=0, local_view_count=0)
            selected.append(item)
        position += len(cards)
        number += 1
    if writes:
        await asyncio.to_thread(card_metadata.cache.set_many, writes, ttl=SNAPSHOT_TTL)
    require_page_data()
    if source_pages in payloads:
        source_total = (source_pages - 1) * source_size + len((payloads[source_pages].get("data") or {}).get("items") or [])
        total = source_total
    total_items = max(0, source_total + uploads - sum(losses.values()))
    return response(selected, refreshing=pending, total=total_items if total is not None else None,
                    pages=max(1, math.ceil(total_items / limit)), source_error=source_failure)
