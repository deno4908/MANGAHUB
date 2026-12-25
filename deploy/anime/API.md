# Anime catalog and playback

The anime frontend reuses MangaHub authentication and whitelist enforcement.
Its `/api/anime/*` requests go to the existing FastAPI service. The source
service listens on **127.0.0.1:3330 only**; do not expose its port or add a public
Cloudflare route to it. Source installation and snapshots remain separate from
this repository.

## Source service

Requires the existing Node 18+ CoiAnime application and its supplied systemd units:

```sh
sudo systemctl enable --now coianime-api.service coianime-refresh.timer
sudo systemctl status coianime-api.service coianime-refresh.timer
curl --fail http://127.0.0.1:3330/api/health
```

The incremental refresh timer updates source metadata every five minutes.
Existing source snapshots and stale-while-revalidate caches allow quick reads
when upstream is slow. No video files are downloaded into the application DB.

## Gateway

| Endpoint | Behavior |
| --- | --- |
| `GET /api/anime/home` | Hero and catalog sections. |
| `GET /api/anime/browse` | Source pagination, keyword, genre, country, category, year and sorting. |
| `GET /api/anime/genres` | Source genre slugs and names. |
| `GET /api/anime/random` | Pick a source title. |
| `GET /api/anime/detail/{slug}` | Metadata, server and episode identifiers; media URLs removed. |
| `POST /api/anime/play/{slug}` | JSON `{ "server": 0, "episode": "episode-slug" }`; return only the selected media URL. |
| `GET /api/anime/image?url=...` | Fallback poster proxy; source validates allowed image hosts. |

All endpoints require an authenticated viewer and the existing site access
policy. Playback additionally requires a bearer token, fresh account checks and
an allowed browser Origin when present. Redis applies per-account, one-minute
limits of 40 playback requests, 240 catalog requests and 720 fallback images;
keys expire automatically. Missing security storage returns 503, exceeded limits
return 429. Private JSON is never shared-cacheable. No secrets belong in frontend
environment variables or source files.

Media URLs necessarily become visible to an authorized browser when playing.
These controls restrict API access; they do not provide DRM or prevent an
authorized user from copying a URL. Video URLs are not persisted in watch history.

## Player

HLS plays directly from the source media CDN, using native HLS on Safari
and lazy-loaded `hls.js` on MSE-capable Chromium/Firefox. Chromium's native HLS
`maybe` response is not treated as reliable support. Adaptive quality, speed, player controls,
fullscreen, picture-in-picture where supported, server/episode selection and
automatic next episode are supported. HLS buffers are bounded and destroyed
on leaving the page. On reopening a saved episode, playback pauses for a
Continue/Start-over choice; opening and closing this prompt does not erase the
saved timestamp. Ten-second back/forward buttons work on desktop and mobile.
On touch screens, a single tap shows/hides controls; a double tap on the left or
right skips ten seconds and a double tap in the center toggles fullscreen.
Scrolling/cancelled touches do not trigger these actions. Safari video fullscreen
is used when element fullscreen is unavailable. Desktop double-click also toggles
fullscreen without first pausing the film.
The timeline shows the hovered/dragged time and commits a drag only on release,
avoiding repeated media seeks while the thumb is moving. The quality indicator
tracks decoded video resolution / active HLS level, separately from the quality
selection. This source's tested HLS manifest does not supply storyboard/image
tracks, so the tooltip displays time without fabricated preview images.
Retries are bounded and an explicit retry is available.
Balanced mode adjusts to network bandwidth and display size with a 20-second
target buffer and 24 MiB buffer cap. Saver mode targets 10 seconds and caps at
480p when variants exist. Quality mode removes display-based capping. A source
with only one encoded quality cannot be made smaller without transcoding it.
The quality selector is disabled for a single-rendition source with an explicit
explanation. Multi-rendition HLS still allows manual selection and switching back
to Auto. Native HLS is labeled as browser-managed rather than offering fake levels.

Some source episodes provide only an embedded player. Such players manage their
own quality/subtitles; their viewing position cannot be read cross-origin.
Hosts that reject framing open in a separate tab. The application does not
decode or rewrite encrypted/obfuscated source readers. Do not proxy HLS segments
through the VPS: the source media CDN can reject foreign server IPs even when
Vietnamese viewers can access it directly.

Run `sudo python3 deploy/anime/patch-source.py` on the origin to update the existing
source parser for genre arrays containing plain strings. This preserves the
existing source installation and takes a backup before replacing its parser.
Catalog endpoints merge known snapshot ratings/genres in one loopback read;
they do not fetch one detail page for each card.

Comments and 1–5 star user ratings reuse MangaHub components and tables under
the separate `anime--{slug}` namespace. Episode comments use `anime-ep--{number}`,
normalizing `01` and `1` across servers. Local view counts reuse checked view
sessions after actual HLS viewing; episode ownership is validated against anime
metadata. The source does not expose a view count. Cards show local views, with
source IMDb displayed separately from MangaHub's 1–5 star community ratings.
No source score is substituted for missing user ratings.
The admin-only silent-view setting suppresses tracking in the anime frontend;
both view-session and counter endpoints also read the saved setting before any
counter write. If this privacy lookup fails, they do not count the view.

Saved/followed anime and HLS viewing positions are currently stored per account
on the current device, separately from manga lists. Cross-device synchronization,
and episode notifications are not implemented by this adapter.
Source year cannot be combined with genre/country. Status and rating filters
apply to the current page only; the interface discloses this limitation.

## Verification

```sh
npm ci
npx tsc --noEmit -p tsconfig.app.json
npm test
npm run build
cd backend
python -m pytest tests/test_anime_gateway.py tests/test_api_access_policy.py -q
```

Tests require the normal backend environment (or development-only test secrets).
They stub upstream responses and do not download actual video. Deploy anime
assets to its separate frontend directory; leave the manga frontend untouched.
Keep the source application, snapshots, `.env` files and SSH keys out of Git.
