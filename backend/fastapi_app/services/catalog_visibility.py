"""Hide verified, unmatched legacy QQ entries without deleting local history."""
import re
import time
from collections import OrderedDict
from copy import deepcopy
from threading import Lock

from fastapi import HTTPException

from fastapi_app.services.cache_service import cache
from fastapi_app.services.public_reads import cached_public_read, missing_from_fresh_catalog, small_catalog_rows

PREFIX = "catalog:qq-sync:v1:"
_publication_lock = Lock()
_publications = OrderedDict()
_PUBLICATION_TTL = 30
_PUBLICATION_WAIT = 3.5
_PUBLICATION_FIELDS = "manga_slug,title,cover_url,genres,publish_status"


def legacy_qq_identifier(identifier):
    value = str(identifier or "").strip().lower()
    from fastapi_app.routers.manga import _extract_mangadex_id
    if _extract_mangadex_id(value):
        return False
    return bool(value and not re.search(r"-\d+$", value))


def remember_matches(found):
    statuses = {PREFIX + identifier: "missing" if item is None else "available"
                for identifier, item in found.items() if legacy_qq_identifier(identifier)}
    if statuses:
        cache.set_many(statuses, ttl=1800)


def unmatched(identifiers, values=None):
    keys = {identifier: PREFIX + identifier for identifier in identifiers if legacy_qq_identifier(identifier)}
    values = cache.get_many(keys.values()) if values is None else values
    return {identifier for identifier, key in keys.items() if values.get(key) == "missing"}


def known_external_title(db, slug):
    return missing_from_fresh_catalog(db, "manga_uploads", _PUBLICATION_FIELDS, slug)


async def publication_snapshot(db):
    return await small_catalog_rows(db, "manga_uploads", _PUBLICATION_FIELDS,
                                    ttl=_PUBLICATION_TTL, wait_seconds=_PUBLICATION_WAIT)


async def published_uploads(db, identifiers):
    """Check local publications before asking a third-party catalog about them."""
    identifiers = tuple(sorted(set(identifiers)))
    if not identifiers:
        return {}

    # Metadata and latest chapters often request different subsets of the
    # same visible cards. Reuse a complete answer only within the original
    # freshness window. A partial hit still uses one normal batched query.
    with _publication_lock:
        now = time.monotonic()
        known = [_publications.get(identifier) for identifier in identifiers]
        rows = ([entry[2] for entry in known if entry[2] is not None]
                if all(entry and entry[0] is db and entry[1] > now for entry in known) else None)

    fields = _PUBLICATION_FIELDS
    def load():
        result = (db.table("manga_uploads").select(fields)
                  .in_("manga_slug", identifiers).eq("status", "published").execute())
        if not isinstance(getattr(result, "data", None), list):
            raise RuntimeError("Invalid local publication response")
        published = {row["manga_slug"]: row for row in result.data}
        with _publication_lock:
            expires = time.monotonic() + _PUBLICATION_TTL
            for identifier in identifiers:
                _publications[identifier] = (db, expires, published.get(identifier))
                _publications.move_to_end(identifier)
            while len(_publications) > 1024:
                _publications.popitem(last=False)
        return result.data

    if rows is None:
        try:
            snapshot = await publication_snapshot(db)
            if snapshot is not None:
                rows = [snapshot[key] for key in identifiers if key in snapshot]
            else:
                rows = await cached_public_read(("published-card-metadata", db, identifiers), load, None,
                                                ttl=_PUBLICATION_TTL, wait_seconds=_PUBLICATION_WAIT, fresh_only=True)
        except RuntimeError:
            rows = None
    if rows is None:
        raise HTTPException(503, "Chưa thể kiểm tra dữ liệu truyện cục bộ. Vui lòng thử lại.")
    return {row["manga_slug"]: {"id": row["manga_slug"], "slug": row["manga_slug"],
            "source": "uploaded", "title": row.get("title") or "", "cover_url": row.get("cover_url") or "",
            "genres": deepcopy(row.get("genres") or []), "status": row.get("publish_status") or "ongoing"}
            for row in rows if row.get("manga_slug") in identifiers}
