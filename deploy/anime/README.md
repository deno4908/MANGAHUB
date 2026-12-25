# Anime frontend

`anime.mangahub.art` serves the anime interface. `standby.mangahub.art` continues serving manga. Both use the current MangaHub backend and access checks.

The interface uses the authenticated `/api/anime` gateway and a source service bound to `127.0.0.1:3330`. Catalog snapshots provide metadata and episode identifiers; only an authenticated playback selection receives its selected media URL. HLS video loads directly from its media CDN. Bookmarks, follows and actual viewing positions are stored per account on the current device. New-episode notifications and cross-device watch-history synchronization are not connected yet.

The anime interface shares the existing MangaHub navbar, hero slider, section headers, genre cloud, discovery layout, filter panel, catalog-card structure, pagination, detail layout, follow/bookmark actions and episode-list template. The adapter changes links and labels to anime routes and episodes. Settings and account authentication are shared. The player uses video-oriented controls in the same visual style. Stars use MangaHub community votes; source IMDb scores appear separately. Missing writer/director credits and release years are explicitly marked unavailable.

The frontends use the canonical `auth.mangahub.art` authentication service and its HttpOnly refresh cookie. Anime reads the shared, non-secret `mh_session_present` hint and asks that service to restore a valid session. It never reads or copies the refresh token in JavaScript. Run `sudo python3 deploy/anime/configure-shared-auth.py` on the VPS to add the exact anime origin to the canonical auth vhost's CORS, CSRF-origin mapping, preflight and OAuth callback maps. The script validates Nginx before reloading it. Existing frontend origins remain supported. A valid session is still checked against account restrictions and the website whitelist.

## Local development

Run `npm install` and `npm run dev`. Open the printed development URL with `?site=anime` to select the anime interface. Production selects the interface by the exact hostname `anime.mangahub.art`. The normal authentication and site-access checks still apply.

## DNS and authentication

Create a proxied CNAME record `anime` targeting `standby.mangahub.art`. Keep the anime hostname outside the adaptive standby Worker routes so it serves its own interface and uses no router Worker requests. Add `https://anime.mangahub.art/auth/callback` to Supabase Authentication Redirect URLs while preserving the existing Site URL and redirect URLs. If reCAPTCHA domain restrictions are enabled, add `anime.mangahub.art` to the existing site's allowed domains.

## VPS deployment

Build using the existing public frontend environment with `npm run build`. Copy `dist` to `/opt/mangahub/anime/dist`. Keep prior hashed assets during rollout so open browser tabs can finish loading their chunks. This directory is separate from the manga frontend.

Enable the HTTP server block from `nginx.conf` first. It serves ACME HTTP challenges from `/var/www/letsencrypt`. If Cloudflare blocks certificate validation, temporarily use a DNS-only A record for `anime` pointing directly to the VPS IPv4 address. A DNS-only CNAME pointing to a proxied hostname can still resolve to Cloudflare and is insufficient for this step. After DNS resolves to the VPS, issue the certificate with `sudo certbot certonly --webroot -w /var/www/letsencrypt -d anime.mangahub.art --non-interactive --agree-tos --register-unsafely-without-email`. Then enable the HTTPS block. Run `sudo nginx -t` before `sudo systemctl reload nginx`. Restore proxying after HTTPS verification. Preserve the current origin ingress rules and Full (strict) TLS. TLS must be valid for the anime hostname before enabling the HTTPS block. Permit the exact anime ACME challenge path through Cloudflare security rules for automatic renewal.

The reverse proxy forwards same-origin `/api/` and `/auth/` to port 8000. It maps the exact anime browser origin to the existing backend frontend origin and rewrites OAuth return URLs to the anime callback. Other origins remain unchanged so CSRF checks can reject them. Authentication, CSRF validation, banned-account checks and the whitelist remain enforced by the backend. Never cache authentication or access-check responses. Direct connections remain supported during DNS transitions. Visitor-IP headers are trusted only from the published Cloudflare edge networks. The anime vhost does not inherit the manga Cloudflare-only connection ACL. Only frontend document POSTs redirect with 303 to a GET, allowing a browser to return from Cloudflare verification.

## Source metadata and server availability

Upload `patch-source.py` and `source-metadata.cjs` together, then run the installer with Python on the VPS. It preserves the existing source parser, backs it up and adds extraction of the current film's release year and writer/director credits from explicit metadata and JSON-LD. Missing credits stay explicitly unavailable. Navigation years and video-upload dates are not treated as release years. Run `node --test deploy/anime/source-metadata.test.cjs` to check extraction offline.

After installation, run `node /path/to/refresh-metadata.cjs /home/ubuntu/apps/coianime` as the source service owner to update existing snapshots once. This migration is sequential, capped at 200 titles and stops after three failures; it downloads no videos or images. Ordinary requests continue serving cached metadata immediately.

Providers that forbid embedding are marked unavailable. Old links automatically select another playable server only when it has the exact same episode number/name; the UI identifies the actual server. If no matching episode exists, it shows an unavailable message instead of opening a broken external tab or guessing another episode. Provider framing policies and encrypted media formats remain intact.
