# VPS domain deployment

`mangahub.cloud`, `standby.mangahub.cloud`, `api.mangahub.cloud`,
`auth.mangahub.cloud` and `anime.mangahub.cloud` use the existing VPS directly
through proxied Cloudflare DNS. The new domain does not use Vercel or the
adaptive routing Worker. Its only public Worker route is
`mangahub.cloud/api/mangadex-edge/*`. The existing shared source Worker also
serves authenticated QQ recovery requests from its workers.dev address.

Both old and new frontend builds use `src/lib/siteHosts.ts`: exact owned
hostnames choose their own API, auth, standby, anime and cookie domains. Other
hosts retain the existing configured development environment. No query string
can choose an API target. Transport concurrency, lazy loading and source
selection behavior are unchanged.

## Build and deploy

Build with the existing public frontend settings and
`VITE_PUBLIC_SITE_DOMAIN=mangahub.cloud`. This changes canonical/Open Graph
URLs and connection hints in the built HTML to the new domain. Never include
private server keys in Vite environment variables.

Copy the build to both `/opt/mangahub/cloud/manga/dist` and
`/opt/mangahub/cloud/anime/dist`; set the anime document title to AnimeHub.
Retain old hashed assets during subsequent deployments and replace
`index.html` last. Existing `.art` frontend directories remain separate.

Install `nginx.conf` as `/etc/nginx/sites-available/mangahub-cloud`, symlink it
from `sites-enabled`, and install `nginx-common.conf` as
`/etc/nginx/mangahub-cloud-common.conf`. These additional virtual hosts reuse
the existing Cloudflare ingress ACL, trusted client-IP mapping, private-hop
validation and timing log format. Install the `.cloud` origin certificate and
key under `/etc/mangahub/tls/cloud/`, with the private key readable only by
root. Validate Nginx before reloading, wait for the new workers to accept
connections, then verify origin TLS using the Cloudflare Origin CA root.
Cloudflare encryption mode stays Full (strict).

Exact new frontend origins map to the existing canonical backend origin while
the old domain remains active. Responses reflect credentialed CORS only for
those exact new origins. OAuth links rewrite only the fixed callback field;
PKCE and HttpOnly verifier cookies remain protected. Authentication cookies
are issued by `auth.mangahub.cloud` and are never copied through JavaScript.
Internal endpoints, Swagger and OpenAPI stay private. Image/API/auth reads go
to the same backend process and existing caches; Redis is not flushed or
moved, and source files are not replaced.

## Authentication and data

Keep the current Supabase project, user identities, database, security Redis
and signing keys. Add the exact root, standby and anime `.cloud`
`/auth/callback` URLs to Supabase's redirect list and add the new root domain to
the existing reCAPTCHA site. Keep old callbacks during transition. The new
domain requires a fresh login because browser cookies cannot be shared
between different registrable domains.

Server-stored manga follows, bookmarks, history and account settings retain
the same identities. Browser-only preferences and local anime follows/watch
history remain at their original origin; this deployment does not silently
transfer localStorage. Email still uses the existing verified mail domain.
Moving mailboxes or provider-verification DNS requires configuration with the
mail provider and is outside this website migration.

## Workers and rollback

The existing router's `.art` behavior and bindings remain intact. Calls from
the source Worker to the new API use the router only as a private service
binding with `VPS_ONLY=true`: one policy read goes to the existing protected
VPS endpoint, without a Vercel hop or a health probe. No public `.cloud` catch-all
router route should be added. Keep both source routes in
`cloudflare/wrangler.toml` so CI preserves the new route.

Cloudflare inventories, original Worker code/settings, Nginx backups and the
operation ledger are private deployment artifacts outside tracked source.
For rollback, restore modified Worker code from the snapshot while retaining
its bindings, and remove only the newly created resources recorded in the
ledger. Existing `.art` DNS, routes and applications remain available until
the new site's login, media and access checks have been accepted. Do not
redirect old API/auth endpoints or invalidate their sessions during rollout.
