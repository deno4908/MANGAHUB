# Film catalog

`GET /api/anime/catalog` is the authenticated, metadata-only browse endpoint.
It merges the enabled sources, groups episodes, filters, and sorts **before**
returning a page. A page contains at most 24 distinct films. Only the last page
of a filtered result can contain fewer than 24 films.

Parameters: `source=all|anime|adult`, `include_adult=true|false`, `page`,
`sort=latest|popular|rating|alphabetical`, `q`, `genre` (comma-separated),
`year`, `status=ongoing|completed`, and `min_rating` (0–5).

The existing authentication and whitelist middleware still applies. Including
the restricted source requires an admin account and explicit opt-in. Hidden
source requests return 404 for other roles. Responses are `private, no-store`;
the shared CDN must never cache a personalized catalog response.

## Ordering and pagination

- A–Z orders the full indexed catalog using Vietnamese letters and natural
  numeric ordering, then selects a page. The existing Node runtime supplies the
  same `Intl.Collator` settings as the browser template, including ignored
  spaces/punctuation. Title ranks are cached across pages and view updates.
  Changing filters resets to page 1.
- Popular and rating use MangaHub's view and user-rating counters, matching
  the card labels. Unrated films keep their latest-order baseline. External
  IMDb scores do not become MangaHub user votes.
- Latest preserves source update order. When a provider does not publish
  comparable update timestamps, the combined list interleaves source ranks;
  it does not invent cross-source timestamps.
- Episodes from the restricted source are grouped across its complete index,
  with genres merged, before pagination. Series with equal titles from
  different sources remain separate.
- Status, year, genre, search, and rating filters operate before pagination.
  Metadata absent from the source cannot be inferred reliably.
  This provider omits years from its main cards, so year membership is indexed
  on demand from its year lists and joined to the main card metadata. An uncached
  year may need a one-time background build; it must not become a false empty
  result. The browser retries the explicit catalog-preparation response while
  displaying the shared loading skeleton.

## Cache and source availability

`fastapi_app/services/anime_catalog.py` keeps complete indexes under
`backend/.anime-catalog/` (override with `ANIME_CATALOG_DIR`). Runtime files are
excluded from Git. No SQLite, video files, playlists, or image downloads are
required by this catalog.

The first full build reads the existing loopback APIs at a maximum of two
concurrent metadata requests per source. Their content filters remain in use.
Build and verify both indexes before switching a deployed frontend to this
endpoint. Without a complete index, the endpoint returns 503 with Retry-After
rather than silently showing a partial list as complete.

Warm requests read the local index and do not contact an upstream source.
New head entries refresh in the background after two minutes; a full refresh
is due after one day. Atomic writes and a per-source process lock preserve the
previous complete index if an upstream request fails. Rating/view aggregates
are cached for one minute. These requests do not add a Cloudflare Worker route.

## UI checks

Home sections deduplicate film IDs before applying limits. `Phim Lẻ Mới`
contains at most 12 cards, matching the other standard grid sections.
Only displayed cards participate in the Home statistics batch. Browse uses
the shared manga grid skeleton, pagination, sidebar and filter UI. A missing
film differs from a temporary provider outage and has no misleading retry
button.

Run the focused checks with the normal backend test environment:

```sh
cd backend
python -m pytest tests/test_anime_catalog.py tests/test_anime_gateway.py -q
```

```sh
npx vitest run src/pages/AnimePage.test.tsx src/pages/AnimeAdult.test.tsx src/lib/animeSort.test.ts
npx tsc --noEmit -p tsconfig.app.json
```
