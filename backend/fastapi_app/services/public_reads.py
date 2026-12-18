"""Bounded, coalesced optional database reads for public catalog pages.

Authentication, moderation decisions and writes never use this cache.
"""
import asyncio
from serverless_runtime import create_task
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import time

_executor = ThreadPoolExecutor(max_workers=6, thread_name_prefix="public-db")
_values = OrderedDict()
_pending = {}


async def cached_public_read(key, loader, default, *, ttl=15, wait_seconds=1.0, fresh_only=False):
    now = time.monotonic()
    previous = _values.get(key)
    if previous and previous[0] > now:
        _values.move_to_end(key)
        return deepcopy(previous[1])
    if fresh_only:
        previous = None
    pending_key = (asyncio.get_running_loop(), key)
    task = _pending.get(pending_key)
    if task is None:
        if len(_pending) >= 24:
            return deepcopy(previous[1] if previous else default)

        async def fetch():
            lifetime = ttl
            try:
                value = await asyncio.get_running_loop().run_in_executor(_executor, loader)
            except Exception:
                if fresh_only:
                    return default
                value = previous[1] if previous else default
                lifetime = 10
            # Coalesce simultaneous reads without retaining large chapter
            # timestamp arrays after their callers have gone away.
            if lifetime <= 0:
                return value
            _values[key] = (time.monotonic() + lifetime, deepcopy(value))
            _values.move_to_end(key)
            while len(_values) > 128:
                _values.popitem(last=False)
            return value

        task = create_task(fetch())
        _pending[pending_key] = task

        def finished(done):
            _pending.pop(pending_key, None)
            if not done.cancelled():
                done.exception()
        task.add_done_callback(finished)
    # An expired successful value is immediately usable while it refreshes.
    if previous:
        return deepcopy(previous[1])
    try:
        return deepcopy(await asyncio.wait_for(asyncio.shield(task), timeout=wait_seconds))
    except asyncio.TimeoutError:
        return deepcopy(default)


def missing_from_fresh_catalog(db, table, fields, slug):
    """Only a complete, still fresh snapshot can rule out a local row."""
    try:
        entry = _values.get(("small-catalog", db, table, fields))
    except TypeError:  # Client has no stable cache key.
        return False
    return bool(entry and entry[0] > time.monotonic()
                and isinstance(entry[1], dict) and slug not in entry[1])


async def small_catalog_rows(db, table, fields, *, ttl, wait_seconds=1.0):
    """Share one bounded public read across different card groups.

    Only a complete response can establish that an arbitrary slug is absent.
    A larger catalog or a lower PostgREST row cap uses filtered queries.
    """
    def load():
        try:
            query = db.table(table).select(fields, count="exact")
        except TypeError:  # Older clients without exact counts
            return None
        if table == "manga_uploads":
            query = query.eq("status", "published")
        result = query.limit(128).execute()
        rows = result.data
        if not isinstance(rows, list):
            raise ValueError("Invalid catalog response")
        if getattr(result, "count", None) != len(rows) or len(rows) > 128:
            return None
        return {row["manga_slug"]: row for row in rows}

    # Keep the client in the bounded key so an old client's identity cannot be
    # recycled for a different RLS context. Failures aren't cached as empties.
    rows = await cached_public_read(("small-catalog", db, table, fields), load, False,
                                    ttl=ttl, wait_seconds=wait_seconds, fresh_only=True)
    if rows is False:
        raise RuntimeError("Catalog lookup unavailable")
    return rows
