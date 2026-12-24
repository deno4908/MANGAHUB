"""Project the crawler JSON into MangaHub cards. Never modify the public catalog."""
from bisect import bisect_left
from datetime import datetime, timezone
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import time
from urllib.parse import urlsplit

from .mixed_catalog_store import _sort_title, slug
from threading import RLock
import math
from .private_library import library_path

SOURCE = "fapmanga"
SLUG = r"[a-z0-9_](?:[a-z0-9_]|-(?!-)){0,159}"
BOOK = re.compile(r"fmp:(" + SLUG + r")", re.ASCII)
TOKEN = re.compile(r"fmp-ch-(" + SLUG + r")--([a-z0-9_-]{1,240})", re.ASCII)
EXCLUDE = re.compile(r"(?:^|-)(?:loli(?:con|ta)?|shota(?:con)?|underage|minor[s]?|children|child|schoolgirl|schoolboy|school-kid|school-?uniform|elementary|middle-school|middle-schooler|shouta|school-girl|school-boy|under-18|teen|kidd?ie|kid|phim-tre-em|high-school|nu-sinh|hoc-sinh|tieu-hoc|tre-em|tre-con|vi-thanh-nien|be-gai|be-trai|(?:[1-9]|1[0-7])-(?:tuoi|years?-old))(?:-|$)")


def root():
    return Path(os.getenv("FMP_STORAGE") or library_path().parent / "fmp")


def eligible(row):
    fields = [row.get("name"), row.get("slug"), *(row.get("origin_name") or []),
              *(row.get("category_slugs") or []), *(c.get("slug") for c in row.get("category", []))]
    return not EXCLUDE.search(slug(" ".join(str(v or "") for v in fields)))


def image_url(value):
    if not isinstance(value, str) or not value:
        return ""
    try:
        url = urlsplit(value)
        if (url.scheme == "https" and "\\" not in value and
                re.fullmatch(r"(?:cdn\.)?fapmanga\.com", url.netloc)):
            return value
    except (TypeError, ValueError):
        pass
    return ""


def timestamp(value):
    if value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except (ValueError, AttributeError, OverflowError):
            pass
    return 0


def card(row, genres=None):
    key = str(row.get("id") or "")
    if not BOOK.fullmatch("fmp:"+key) or "--" in key or not row.get("name") or not eligible(row):
        return None
    cats = row.get("category") or [{"slug": name, "name": (genres or {}).get(name, name.replace("-", " "))}
                                  for name in row.get("category_slugs", [])]
    latest = (row.get("chaptersLatest") or row.get("latest_chapters") or [{}])[0]
    cid = str(latest.get("id") or "")
    updated = latest.get("publish_at") or row.get("updatedAt") or row.get("updated_at") or ""
    mid = "fmp-" + key
    raw = dict(id=mid, slug=mid, name=row["name"], source=SOURCE,
               status=row.get("status") or "ongoing", author=row.get("author") or [],
               artist=row.get("artist") or [], origin_name=row.get("origin_name") or [],
               year=row.get("year") or 0, category=cats, cover_url=image_url(row.get("cover_url") or ""),
               latest=str(latest.get("chapter_name") or latest.get("chapter_title") or ""), updatedAt=updated,
               latestToken="fmp-ch-" + cid if cid.startswith(key+"--") and TOKEN.fullmatch("fmp-ch-"+cid) else "",
               sourceViews=int(row.get("view_count") or 0), tagsResolved=bool(cats), groups=["latest"], content_rating="mature")
    return dict(id=mid, title=raw["name"], source=SOURCE, raw=raw, status=raw["status"],
                search_titles=raw["origin_name"], tags=[g["slug"] for g in cats if g.get("slug")],
                year=raw["year"], mature=True, updated=timestamp(updated))



def export_json(snapshot, folder):
    """Build a read-only JSON Lines export of the crawler's own JSON for small VPSes."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    data = json.loads(Path(snapshot).read_text(encoding="utf8"))
    categories = [dict(name=r["name"], slug=r["slug"]) for r in data["categories"]
                  if eligible({"category":[r]})]
    names = {r["slug"]: r["name"] for r in categories}
    (folder / "genres.json").write_text(json.dumps(categories), encoding="utf8")
    def iso(ms):
        return datetime.fromtimestamp(ms/1000, timezone.utc).isoformat() if ms else ""
    chapters = {r["id"]: r for r in data.get("chapters", [])}
    rows = []
    for row in data["manga"]:
        latest = [chapters[k] for k in row.get("latest_chapter_ids", []) if k in chapters]
        if latest:
            top = latest[0]
            row = dict(row, chaptersLatest=[dict(top, publish_at=iso(top.get("publish_at_ms")))],
                       updatedAt=iso(row.get("updated_at_ms")))
        if item := card(row, names):
            rows.append(item)
    return write_cards(folder / "cards.jsonl", rows)


def write_cards(path, rows):
    rows.sort(key=lambda c: (_sort_title(c["title"]), -c["updated"], c["id"]))
    alpha = {c["id"]: i for i, c in enumerate(rows)}
    rows.sort(key=lambda c: (-c["updated"], alpha[c["id"]]))
    with path.open("wb") as out:
        for c in rows:
            attrs = compact(c, alpha[c["id"]])
            out.write(json.dumps(attrs, separators=(",", ":")).encode() + b'\t'
                      + json.dumps(c, ensure_ascii=False, separators=(",", ":")).encode() + b'\n')
    return len(rows)


def compact(c, alphabetical):
    search = slug(" ".join([c["title"], *c["search_titles"], *c["raw"]["author"], *c["raw"]["artist"]]))
    return [c["id"], c["updated"], alphabetical, c["year"], c["status"], c["tags"], search, c["raw"]["sourceViews"]]


def rank(row, order):
    title = _sort_title(row.get("title", ""))
    updated = -row.get("updated", 0)
    end = (row.get("source", ""), row["id"])
    if order == "alphabetical":
        return (title, updated, *end)
    prefix = ()
    if order == "rating":
        prefix = (-row.get("rating_average", 0), -row.get("rating_count", 0))
    if order in ("popular", "rating"):
        prefix += (-row.get("views", 0),)
    return (*prefix, updated, title, *end)


def stats_for(stats, row):
    key = row["id"]
    data = stats.get(key, {})
    return dict(views=data.get("views", 0), rating_average=data.get("rating_average", 0),
                rating_count=data.get("rating_count", 0))


def read_json(path, default):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return default


class FmpCatalog:
    def __init__(self, storage):
        self.path = storage
        self.lock = RLock()
        self.categories = read_json(storage / "genres.json", [])
        self.recent = read_json(storage / "recent.json", {})
        self.index = None
        self.rows = storage / "cards.jsonl"
        self.windows = {}
        self.version = 0

    def genres(self):
        return self.categories

    def lookup(self, key):
        with self.lock:
            if key in self.recent:
                return self.recent[key]
            ref = next((row[-1] for row in self._entries() if row[0] == key), None)
            if ref is not None:
                with self.rows.open("rb") as stream:
                    return self._decode(ref, stream)

    def enrich_genres(self, row):
        # A detail response can fill a missing classification before the next
        # list refresh. Keep the list's release date and chapter identity.
        item = card(row)
        if not item or not item["tags"]:
            return
        with self.lock:
            previous = self.lookup(item["id"])
            if not previous or previous["tags"]:
                return
            self._publish([dict(previous, tags=item["tags"], raw=dict(previous["raw"],
                category=item["raw"]["category"], tagsResolved=True))])

    def indexed_tags(self):
        with self.lock:
            tags = {e[0]: bool(e[5]) for e in self._entries()}
            tags.update({k: bool(v["tags"]) for k, v in self.recent.items()})
            return tags

    def backfill(self, rows):
        # A detail or the live feed may have arrived while we read the index.
        # Fill gaps only. Never replace fresher chapter data with a snapshot.
        with self.lock:
            extra = []
            for row in rows:
                item = card(row)
                if not item:
                    continue
                old = self.lookup(item["id"])
                if not old:
                    if item["raw"]["latestToken"]:
                        extra.append(item)
                elif item["tags"] and not old["tags"]:
                    extra.append(dict(old, tags=item["tags"], raw=dict(old["raw"],
                        category=item["raw"]["category"], tagsResolved=True)))
            self._publish(extra)
            return len(extra)

    def refresh(self, rows, categories=()):
        extra = [c for row in rows if (c := card(row))]
        with self.lock:
            if categories:
                self.categories = [dict(slug=r["slug"], name=r["name"]) for r in categories
                                   if eligible({"category": [r]})]
            for c in extra:
                old = self.lookup(c["id"])
                if old and old["updated"] > c["updated"]:
                    tags, categories_for_card = c["tags"], c["raw"]["category"]
                    c.update(old)
                    if not old["tags"] and tags:
                        c.update(tags=tags, raw=dict(old["raw"], category=categories_for_card, tagsResolved=True))
                elif old and not c["tags"] and old["tags"]:
                    c["tags"] = old["tags"]
                    for field in ("category", "tagsResolved"):
                        c["raw"][field] = old["raw"][field]
            self._publish(extra)

    def _publish(self, extra):
        with self.lock:
            if any(self.recent.get(c["id"]) != c for c in extra):
                self.recent.update({c["id"]: c for c in extra})
                self.version += 1
                self.path.mkdir(parents=True, exist_ok=True, mode=0o700)
                if len(self.recent) > 512:
                    # Merge the overlay before dropping any entry. Offsets change
                    # when the index is replaced so old windows must expire too.
                    merged = list(self.recent.values())
                    if self.rows.exists():
                        with self.rows.open("rb") as stream:
                            merged.extend(self._decode(r[-1], stream) for r in self._entries()
                                          if r[0] not in self.recent)
                    tmp = self.path / f".cards-{os.getpid()}.tmp"
                    write_cards(tmp, merged)
                    os.replace(tmp, self.rows)
                    self.windows.clear()
                    self.index = None
                    self.recent.clear()
                temp = self.path / f".recent-{os.getpid()}.tmp"
                temp.write_text(json.dumps(self.recent), encoding="utf-8")
                os.replace(temp, self.path / "recent.json")

    def _entries(self):
        # Keep only search keys and byte offsets in memory. Load at most the
        # requested page of full cards from the reader's own JSONL export.
        if self.index is None:
            if not self.rows.exists():
                return []
            entries = []
            if self.rows.exists():
                with self.rows.open("rb") as stream:
                    for line in stream:
                        attrs, payload = line.split(b"\t", 1)
                        mid, date, alpha, year, status, tags, search, views = json.loads(attrs)
                        entries.append((mid, date, alpha, year, status, "|".join(tags), search, views, stream.tell()-len(payload)))
            self.index = entries
        return self.index

    def _select(self, opts, stats):
        hidden = set(opts.get("hidden") or ())
        terms = [t for t in slug(opts.get("keyword")).split("-") if t]
        groups = [set(map(slug, group)) for group in opts.get("genres", ())]
        status, year = opts.get("status"), opts.get("year")
        minimum = opts.get("min_rating", 0)
        order = opts.get("sort", "popular")

        def accept(mid, date, alpha, yr, state, tags, text, *_):
            if mid in hidden or (year and yr != year) or (status and state != status):
                return False
            if minimum and stats.get(mid, {}).get("rating_average", 0) < minimum:
                return False
            if terms and not all(word in text for word in terms):
                return False
            if groups:
                names = set(tags.split("|")) if isinstance(tags, str) else set(tags)
                if any(not names.intersection(g) for g in groups):
                    return False
            return True

        if not opts.get("mature"):
            return []
        chosen = [r for r in self._entries() if r[0] not in self.recent and accept(*r)]
        if order == "alphabetical":
            chosen.sort(key=lambda r: r[2])
        elif order in ("popular", "rating"):
            def activity(r):
                a = stats.get(r[0], {})
                views = a.get("views", 0)
                if order == "popular":
                    return -views
                return (-a.get("rating_average", 0), -a.get("rating_count", 0), -views)
            chosen.sort(key=activity)
        # A small live overlay supersedes the static export. Binary insertion
        # only decodes the few full names needed to resolve ties.
        refs = [r[-1] for r in chosen]
        extra = [c for c in self.recent.values() if accept(*compact(c, 0))]
        extra.sort(key=lambda c:rank(dict(c, **stats_for(stats, c)), order))
        if not refs:
            return extra
        with self.rows.open("rb") as stream:
            def key(ref):
                row = self._decode(ref, stream)
                return rank(dict(row, **stats_for(stats, row)), order)
            for c in extra:
                refs.insert(bisect_left(refs, key(c), key=key), c)
        return refs

    @staticmethod
    def _decode(ref, stream):
        if isinstance(ref, dict):
            return ref
        stream.seek(ref)
        return json.loads(stream.readline())

    def page(self, **opts):
        from uuid import uuid4
        from .fmp_activity import summary
        limit = opts.get("limit", 24)
        now = time.monotonic()
        match = json.dumps({k:v for k,v in opts.items() if k not in ("limit", "page", "snapshot")}, sort_keys=True)
        stats = summary()
        with self.lock:
            requested = opts.get("snapshot")
            current = (match, self.version, stats)
            token = next((k for k, (when, signature, _) in reversed(self.windows.items())
                          if when > now - 900 and signature[0] == match
                          and (k == requested if requested else signature == current)), None)
            if token is None:
                refs = self._select(opts, stats)
                token = uuid4().hex
                self.windows[token] = (now, current, refs)
                if len(self.windows) > 8:
                    del self.windows[next(iter(self.windows))]
            else:
                refs = self.windows[token][2]
            total = len(refs)
            pages = max(1, math.ceil(total / limit))
            page = min(opts.get("page", 1), pages)
            part = refs[(page-1)*limit:page*limit]
            if any(isinstance(ref, int) for ref in part):
                with self.rows.open("rb") as stream:
                    part = [self._decode(ref, stream) for ref in part]
            items = [dict(c, raw=dict(c["raw"]), **stats_for(stats, c)) for c in part]
            return dict(items=items, total=total, pages=pages, page=page, limit=limit, snapshot=token)


@lru_cache(2)
def _catalog(folder):
    return FmpCatalog(folder)


def catalog():
    return _catalog(root())


class CombinedCatalog:
    """Merge two sorted page APIs without joining, copying or writing their stores."""

    def __init__(self, public):
        self.public = public

    def page(self, **opts):
        order, page, limit = opts.get("sort", "popular"), opts.get("page", 1), opts.get("limit", 24)
        snapshot = opts.get("snapshot") or ""
        sources = (self.public, catalog())
        starts = [s.page(**{**opts, "page": 1, "snapshot": snapshot[i*32:i*32+32]})
                  for i, s in enumerate(sources)]
        windows = [{0:start["items"]} for start in starts]
        sizes = [start["total"] for start in starts]

        def at(i, index):
            bucket, pos = divmod(index, limit)
            if bucket not in windows[i]:
                params = dict(opts, page=bucket+1, snapshot=starts[i]["snapshot"])
                windows[i][bucket] = sources[i].page(**params)["items"]
            return windows[i][bucket][pos]

        total = sum(sizes)
        pages = max(1, math.ceil(total / limit))
        page = min(page, pages)
        offset = (page - 1) * limit
        lo, hi = max(0, offset - sizes[0]), min(offset, sizes[1])
        while lo < hi:
            mid = (lo + hi) // 2
            if rank(at(1, mid), order) < rank(at(0, offset-mid-1), order):
                lo = mid + 1
            else:
                hi = mid
        pos = [offset-lo, lo]
        items = []
        for _ in range(min(limit, total-offset)):
            pick = min((i for i in (0, 1) if pos[i] < sizes[i]), key=lambda i: rank(at(i, pos[i]), order))
            items.append(at(pick, pos[pick]))
            pos[pick] += 1
        return dict(items=items, total=total, pages=pages, page=page, limit=limit,
                    snapshot="".join(r["snapshot"] for r in starts))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Build an offline FapManga index before starting MangaHub.")
    parser.add_argument("snapshot")
    parser.add_argument("destination")
    args = parser.parse_args()
    print(export_json(args.snapshot, args.destination))
