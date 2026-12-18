# Vercel primary and VPS standby

Users normally enter `https://mangahub.art`. A failed frontend navigation is
redirected temporarily (307) to `https://standby.mangahub.art`, preserving its
path and query. The old `:8443` lab redirects to the standard HTTPS port.
Direct standby navigation also returns to the primary when it is healthy and
the standby offers no measured latency advantage. An outage takes precedence;
proactive standby selection additionally requires available VPS capacity.

HTML document POSTs reaching the standby during a browser handoff are served
through an internal GET of the SPA entry point. This avoids Nginx's static-file
405 without another browser redirect or Worker call. Only frontend documents
qualify; API/auth writes, static files and origin-access gates keep their normal
method handling. Run `python3 deploy/standby/test_nginx_navigation.py` on Linux
with Nginx installed to verify the template against disposable loopback fixtures.

The standby serves the same deployed frontend assets. Its frontend still calls
the canonical `api` and `auth` hosts, retaining their secure cookies. OAuth
returns to the frontend where login began; both callback URLs must be allowed
in Supabase. A shared, noncredential cookie hints that the frontend should
restore a session from the canonical auth host's HttpOnly cookie. The router
recognizes only the two exact, application-owned frontend
origins when adapting credentialed CORS and CSRF origin headers. It does not
trust arbitrary subdomains. Application authentication, whitelist checks,
reCAPTCHA, rate limits and the Vietnam frontend policy remain enabled.

The VPS runs the complete combined app with its local Redis cache and the
same security Redis, Supabase project, JWK and signing secrets as production.
The source Worker uses an `ACCESS_ROUTER` service binding: a same-zone HTTP
fetch alone would skip the router and break source access during Vercel outages.
QQ source failures preserve browser recovery hints and do not count as host
outages. Never publish secrets in frontend variables, logs or headers.

## Native security Redis

When the native VPS serves API and authentication after the external security
store has been retired, `REDIS_SECURITY_URL` can point to a dedicated local
Redis instance. Keep `SECURITY_REQUIRE_REDIS=true` and TLS verification enabled.
The existing content cache on port 6379 uses eviction and is disposable; using
another database number on that same instance does not isolate security keys
from its eviction policy.

The templates [mangahub-security-redis.service](mangahub-security-redis.service)
and [redis-security.conf.template](redis-security.conf.template) define a
separate instance on loopback TLS port 6380, with a 32 MB key budget,
`noeviction`, AOF persistence and `appendfsync always`. Keep the generated
`/etc/redis/mangahub-security.secret.conf` readable only by root and the Redis
service group. No Redis port needs an AWS inbound rule or a public DNS record.

Before changing the app environment:

1. Install the unit and Redis configuration with the deployment's existing
   local TLS certificate and CA. Generate a distinct password outside Git.
2. Start the new service and verify authenticated TLS, its memory policy and
   AOF settings. Write a random maintenance key with a short expiry, restart
   only the new Redis, verify the key survived, then delete that test key.
3. Back up the private app environment. Set `REDIS_SECURITY_URL` to the new
   loopback TLS URI, including the trusted CA path. Preserve `REDIS_URL` and
   the content cache. With the content fallback configured, the existing
   `mh:security:store-cutover:v1` guard rejects JWTs from older login sessions.
4. Install [native-security-redis.conf](native-security-redis.conf) as the
   standby service's `security-redis.conf` systemd drop-in. Initialize the
   cutover in the new store, drain active requests and restart the app once.
5. Verify that old sessions are rejected, a new login completes, CSRF and
   credentialed CORS remain enforced, and auth rate limits use the local store.

If the previous store is unavailable, its session and revocation ledger cannot
be copied safely. Require a fresh login after cutover. Accounts, whitelist,
reading history, bookmarks and follows remain in Supabase. This is an explicit
store migration, not automatic authentication failover. Before allowing another
backend origin to serve authenticated requests again, connect it to the same
security authority through a private verified connection; do not run independent
revocation ledgers or reopen the Redis port publicly.

### RAM and disk limits on the 1 GB VPS

The two stores have separate budgets; never enable eviction on the security
instance to make space. Expiring security keys retain their original TTLs;
the signing key and migration cutoff intentionally have no expiry.

| Store | Redis allocation budget | Connection buffers | Process RAM ceiling | Swap ceiling | Disk persistence |
| --- | --- | --- | --- | --- | --- |
| Content cache | 96 MiB, `allkeys-lru` | 32 MiB aggregate, 256 clients | 160 MiB | 128 MiB | Disabled |
| Security | 32 MiB, `noeviction` | 8 MiB aggregate, 128 clients | 96 MiB | 32 MiB | AOF, fsync on every write |

Connection buffers count toward Redis memory accounting; they are not extra
cache capacity. Process limits allow for allocator overhead and background AOF
rewrites. This authority also holds catalog coordination snapshots; keep room
for those larger records when setting client limits. The security connection
limits allow up to 16 MiB per input/value and 8 MiB of queued output per client.
A stalled client may be disconnected to protect memory; existing security keys
remain.

Include [redis-content-limits.conf](redis-content-limits.conf) **last** in the
existing private `/etc/redis/redis.conf`. Install
[redis-content-resources.conf](redis-content-resources.conf) as its indicated
systemd drop-in. Keep the cache's TLS and credentials unchanged. On an existing
server, apply only these supported settings with authenticated local `CONFIG
SET`, persist them in the config files, then apply the swap ceiling with
`systemctl set-property --runtime redis-server.service MemorySwapMax=128M`.
Do not restart or flush a warm cache just to apply these limits. Verify existing
client buffers and swap are below the new limits before changing them.

The security AOF automatically compacts at 50% growth once it reaches 8 MiB;
its RDB preamble and incremental fsync keep rewrite work bounded. Compaction
preserves live sessions, revocations and their expiries. It needs temporary disk
space for both old and new files: keep at least 256 MiB free, and more when
other services use the same filesystem. AOF rewrite failure or unrelated files
can still fill a disk; `maxmemory` is not a filesystem quota. Never delete live
AOF files, shorten revocation TTLs or disable persistence to reclaim space.

Both Redis units log to the journal with a 50-message/30-second rate limit.
Journal disk retention remains controlled by the host's journald configuration.
These settings add no Cloudflare requests, external health probes or source
fetches. Verify authenticated PING, unchanged permanent security keys, expiring
test records and successful AOF compaction after applying them.

### Resource priorities on the 1 GiB standby

The standby uses [systemd memory protection](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)
to reduce contention with maintenance jobs. All four services run in
`system.slice`. The parent budget covers the sum of the four child budgets.
On a fresh dedicated host with the same layout and no existing protection,
apply the settings without restarting the services.

```sh
sudo systemctl set-property system.slice MemoryLow=464M
sudo systemctl set-property mangahub-standby.service MemoryLow=400M CPUWeight=200 MemorySwapMax=32M
sudo systemctl set-property nginx.service MemoryLow=16M
sudo systemctl set-property redis-server.service MemoryLow=32M
sudo systemctl set-property mangahub-security-redis.service MemoryLow=16M
```

Keep any higher existing protection budgets. The 32 MiB application swap
cap limits disk paging during bursts of image and catalog requests. It
leaves less headroom during exceptional peak loads. Check
`systemctl show mangahub-standby -p MemoryLow -p MemoryCurrent -p MemoryPeak -p MemorySwapCurrent -p MemorySwapMax -p NRestarts`
and `memory.events` in the service cgroup after heavy reads. Lowering the
cap does not immediately bring already swapped pages back into RAM.
To restore the previous 1 GiB configuration, set the application's
`MemoryLow=256M MemorySwapMax=512M` and the parent slice's `MemoryLow=320M`.

## Selection and recovery

With `DAILY_HEALTH_SHARED=true`, one persisted health snapshot is refreshed
at most once per 24 hours. Active isolates read that saved file at most once a
minute; this does not probe both origins for every reader. See
[DAILY_HEALTH.md](DAILY_HEALTH.md) for the timer, private file and route setup.
Distance estimates use timings observed at the reader's Cloudflare location,
not country alone or the daily job's location. Ordinary reads do not wait for
background snapshot reads. Actual safe-read failures can try the other origin
once without waiting for tomorrow's snapshot.

While both origins are healthy, the standby receives at most a 10% API share,
increasing to 25% when measured faster or when the primary reports congestion.
Frontend navigation only moves proactively when the standby is measured
faster, or the primary is congested. Shares are intentionally bounded for a
1 GB machine. No extra share is assigned with low memory, excessive load or
more than eight active app requests. Actual primary outages take precedence.
A new daily snapshot can restore a previously failed origin; rereading the
same snapshot does not erase an observed failure. The optional legacy probe
mode uses its own recovery sampling rules.
Images retain the healthy Vercel origin to avoid fragmenting its warm cache;
they still fall back to the VPS on a Vercel failure. Image quality is unchanged.

GET/HEAD can be retried once at the other origin. Submitted writes are never
automatically replayed: a lost response might follow an already committed
write. A request already in flight during an outage can still fail.

## Deployment and rollback

`Manage adaptive standby router` is manual, with `inspect`, `prepare`,
`activate`, `update` and `rollback` operations. Inspect does not change routing. Prepare
deploys detached and verifies both origins. Prepare refuses to detach an already
active router. Activate retains its current routes while deploying, then verifies
that all four hostnames are Cloudflare proxied and preserves the more-specific
MangaDex source route. Rollback restores the existing country Worker on the
primary frontend and removes this router's other public routes.

Before activation, deploy the backend QQ recovery fixes to Vercel, install the
VPS service and private Nginx configuration, and verify that the VPS frontend
matches the current deployed Vercel frontend. Retain old hashed assets across
frontend updates. Update the VPS release whenever deploying application changes.
Never copy `.env` files or virtual environments into a release archive.

During a primary-provider incident, `update` deploys the tested router on its
existing routes and preserves their failure policies, then verifies the saved
daily snapshot and standby frontend/API/auth. It does not require the primary
to be healthy or attach additional routes. A Vercel 402 carrying its explicit
deployment-disabled marker counts as an origin outage; an application's normal
402 does not. Safe reads may fail over once; submitted writes are not replayed.

VPS origin requests require both the Cloudflare address allowlist and a private
origin credential injected by the Worker. The public standby frontend is also
served through that Worker, so Redis and the backend port stay private. Fixed
operator probes require the origin credential; they never accept arbitrary
destination URLs or return account responses. A temporary single-IP test pin,
if configured, is valid for at most 15 minutes and grants no application access.

The two frontends have separate browser storage. Unsynced local-only data does
not automatically cross domains, and a previously established login may need
restoring from the canonical auth cookie. Hosted service failures, source
blocking and Cloudflare plan quotas are independent of the two host machines;
this configuration does not provide unlimited capacity or guaranteed uptime.


## Free-plan image routing

### Cloudflare-to-origin connection reuse

On Nginx 1.25.1 or newer, both TLS vhosts enable HTTP/2 and advertise a maximum
of 64 concurrent streams per connection. Cloudflare's HTTP/2 to Origin feature
is available on the Free plan and enabled by default. Confirm it remains enabled
under Speed / Settings / Protocol Optimization. This lets image and API reads
reuse TLS connections without changing browser image concurrency or sending
another request. The origin API timing log records the negotiated protocol
without URLs, client addresses or credentials.

Validate with `nginx -t`, then reload Nginx gracefully; do not restart the
backend. Run `python3 -m unittest discover -s deploy/standby -p 'test_nginx_*.py'`
with Nginx, h2 and cryptography installed. The TLS fixture negotiates ALPN h2,
sends authorized/unauthorized reads concurrently for the same image URL, and
checks that a submitted refresh body reaches the backend once. The separate
cleartext fixtures continue testing HTTP/1.1 compatibility and navigation.

This is transport optimization, not a public CDN image cache. Protected image
responses retain `private, no-store` and their per-request access checks.
Do not override them with Cache Everything or a forced edge TTL: a cache hit
could otherwise bypass a later whitelist, logout or revocation decision.
Images remain outside Worker routes, so this change adds no Worker invocations.

The `quota-relief` operation installs explicit no-script routes for image
endpoints on `api`/`standby` and static assets on the two frontend hosts. This
keeps their high-volume downloads out of the Workers invocation quota. JSON
API, auth, navigation and the more-specific source Worker remain unchanged.
The router still handles their existing host selection and mutations.

The standby frontend downloads images from its local image proxy with no
additional health request. Other frontend sessions start at the public API
host. A fixed owned image GET/HEAD may retry once at the other owned hostname
after a network/host error; a successful fallback selects that image origin
for 60 seconds. Permission errors, missing images, rate limits and QQ source
errors retain the existing recovery behavior. No writes are replayed.

Nginx accepts only image/static public paths without the private Worker header,
from the existing Cloudflare IP allowlist. It derives their client IP from
Cloudflare's overwritten header, not a caller's private routing headers.
Internal, JSON and auth endpoints still require the private hop. No shared
image caches or Redis/public origins are introduced.

API/auth routes use request-limit fail-open: when Workers quota is exhausted,
their DNS origin still validates authentication, site policy, rate limits
and CSRF. Frontend fail-open is enabled only after an independent Cloudflare
WAF country rule is installed; if the token lacks Rulesets permissions, the
operation reports the exact rule and retains frontend fail-closed. The rule
preserves the Vietnam frontend policy independently of the Worker budget.

Quota relief reduces invocations; it does not make the free plan unlimited.
Source relay calls still consume the same account-wide free budget. While
quota is exhausted, no new Worker-based routing decision or source relay can
run; origin image fallback and API/auth bypass do not require it.

### Independent API DNS during a Vercel pause

Both Nginx templates handle standard browser CORS preflights for the allowed
frontend origins after the ingress ACL. These return 204 with a 600 second
preflight lifetime and no upstream header time. Other origins, headers and
methods retain the application CORS checks. Every actual API request still
goes through the backend. Run `python -m unittest discover -s deploy/standby -p 'test_nginx*.py'`
with Nginx, h2 and cryptography installed to exercise the loopback fixtures.

An image route bypassing Workers uses the DNS origin directly. If `api` still
points at a paused Vercel deployment, the image and its CORS preflight can
return provider 402 even while JSON requests recover through the router.
Use `nginx-api-auth.conf.template` on the ready VPS before changing DNS:

1. Keep `api`, `auth` and `standby` proxied. Prepare a certificate covering
   exactly `api.mangahub.art` and `auth.mangahub.art`; generate and retain its
   private key on the VPS. Install the matching certificate/key at the paths
   in the template and verify both names before exposing the new vhost.
2. Install the template alongside the existing standby vhost. Keep the
   Cloudflare ingress allowlist, validate with `nginx -t`, reload Nginx and
   check API/auth preflights, CSRF and the standby OAuth callback. No backend
   restart is needed. This vhost exposes only API/auth/health paths and strips
   untrusted private routing hints; the backend still checks every reader.
3. Create `primary-origin.mangahub.art` as a DNS-only alias/address for the
   existing Vercel ingress, never for the VPS. Deploy and verify
   `PRIMARY_RESOLVE_OVERRIDE=primary-origin.mangahub.art` **before** repointing
   public API/auth DNS. The Worker keeps the public request host and TLS name
   while resolving primary requests through this fixed same-zone alias.
4. Point the proxied `api` and `auth` records at `standby.mangahub.art`.
   Image bypasses and quota fail-open requests now reach the ready VPS.
   Preserve the old DNS values for rollback; keep all existing source/image
   Worker route exclusions and cookie configuration unchanged.
5. Verify `/health`, `/auth/health`, image preflights and authenticated reads.
   Anonymous denied reads should remain denied. Check that responses expose
   neither private routing headers nor the origin address. The daily primary
   health check must still target Vercel independently of these DNS records.

Saved health metadata is shared and coalesced. Requests from the exact standby
frontend origin already select the VPS, so their metadata refresh runs in the
background, including for preflights and writes. Backend authentication and
CSRF still run, and a write is never replayed. This adds no health probes or
image Worker invocations. It cannot repair a QQ source challenge or provide
source data that has never been cached successfully.

## Shared QQ and MangaDex discovery catalog

`/manga?source=all` uses `/api/manga/browse-all`. It requires a complete QQ
manifest and the existing Vietnamese MangaDex release index before returning
cards. It never substitutes one source while the other is preparing. All four
orders and the genre/status/year/minimum-rating/search/maturity/moderation
filters run before pagination. Popularity and ratings use MangaHub counters,
including verified historical aliases, rather than QQ's unrelated source views.

Prepare public QQ metadata from an allowed connection, without user cookies:

```bash
cd backend
python scripts/prepare_qq_catalog.py --output .mixed-catalog/qq-manifest.json
```

This finite, resumable task fetches listing HTML only, with two bounded workers;
it does not download images or call a MangaHub Worker. If the source denies
the server connection, prepare this public manifest on an allowed machine and
copy it to the standby server. Do not run the crawl on every deployment or
user request. The source itself does not label every title with genres; absent
genres are not guessed from the title.

On the native server, after the existing Vietnamese release index is ready:

```bash
sudo -u mangahub /opt/mangahub/venv/bin/python \
  /opt/mangahub/standby/backend/scripts/build_mixed_catalog.py \
  --env-file /etc/mangahub/standby.env \
  --qq-manifest /opt/mangahub/standby/backend/.mixed-catalog/qq-manifest.json
```

The disposable SQLite index defaults to `backend/.mixed-catalog/catalog-v2.sqlite3`;
`MIXED_CATALOG_PATH` can override it. Keep its directory writable by the app
and outside Nginx's public root. It has a 128 MiB page limit, a 2 MiB SQLite
page cache and at most eight 15-minute selections containing compact row IDs.
It stores public card metadata and aggregate counters, never auth decisions,
user IDs, individual ratings, tokens or image bodies. Existing QQ responses
update it without a second fetch; an on-demand shared latest-page read is
limited to once per minute while the tab is used. MangaDex adopts the existing
release index. Health-monitor frequency and image Worker exclusions do not change.

Home can warm two small discovery JSON pages after its main data has loaded.
The browser loads them sequentially during idle time, reuses the exact query
cache and skips background work on hidden tabs, offline/slow/data-saving
connections, or while foreground requests are pending. Discovery warms only
the next two pages. This does not preload image bodies or create a polling loop.
