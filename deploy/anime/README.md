# Anime frontend

`anime.mangahub.art` serves the anime interface. `standby.mangahub.art` continues serving manga. Both use the current MangaHub backend and access checks.

The current release is a UI preview. Anime titles, episode counts and posters are fictional interface samples. Video sources, actual watch history and episode notifications await the anime API. Preview bookmarks and follows are stored per account on the current device. Player preferences are stored on the current device.

The anime interface shares the existing MangaHub navbar, hero slider, section headers, genre cloud, discovery layout, filter panel, catalog-card structure, pagination, detail layout, follow/bookmark actions and episode-list template. The adapter changes links and labels to anime routes and episodes. Settings and account authentication are shared. The player uses video-oriented controls in the same visual style. Unknown ratings, studio credits and view counts stay explicitly unavailable until the API is connected.

The frontends use the canonical `auth.mangahub.art` authentication service and its HttpOnly refresh cookie. Anime reads the shared, non-secret `mh_session_present` hint and asks that service to restore a valid session. It never reads or copies the refresh token in JavaScript. Run `sudo python3 deploy/anime/configure-shared-auth.py` on the VPS to add the exact anime origin to the canonical auth vhost's CORS, CSRF-origin mapping, preflight and OAuth callback maps. The script validates Nginx before reloading it. Existing frontend origins remain supported. A valid session is still checked against account restrictions and the website whitelist.

## Local development

Run `npm install` and `npm run dev`. Open the printed development URL with `?site=anime` to select the anime interface. Production selects the interface by the exact hostname `anime.mangahub.art`. The normal authentication and site-access checks still apply.

## DNS and authentication

Create a proxied CNAME record `anime` targeting `standby.mangahub.art`. Keep the anime hostname outside the adaptive standby Worker routes so it serves its own interface and uses no router Worker requests. Add `https://anime.mangahub.art/auth/callback` to Supabase Authentication Redirect URLs while preserving the existing Site URL and redirect URLs. If reCAPTCHA domain restrictions are enabled, add `anime.mangahub.art` to the existing site's allowed domains.

## VPS deployment

Build using the existing public frontend environment with `npm run build`. Copy `dist` to `/opt/mangahub/anime/dist`. Keep prior hashed assets during rollout so open browser tabs can finish loading their chunks. This directory is separate from the manga frontend.

Enable the HTTP server block from `nginx.conf` first. It serves ACME HTTP challenges from `/var/www/letsencrypt`. If Cloudflare blocks certificate validation, temporarily use a DNS-only A record for `anime` pointing directly to the VPS IPv4 address. A DNS-only CNAME pointing to a proxied hostname can still resolve to Cloudflare and is insufficient for this step. After DNS resolves to the VPS, issue the certificate with `sudo certbot certonly --webroot -w /var/www/letsencrypt -d anime.mangahub.art --non-interactive --agree-tos --register-unsafely-without-email`. Then enable the HTTPS block. Run `sudo nginx -t` before `sudo systemctl reload nginx`. Restore proxying after HTTPS verification. Preserve the current origin ingress rules and Full (strict) TLS. TLS must be valid for the anime hostname before enabling the HTTPS block. Permit the exact anime ACME challenge path through Cloudflare security rules for automatic renewal.

The reverse proxy forwards same-origin `/api/` and `/auth/` to port 8000. It maps the exact anime browser origin to the existing backend frontend origin and rewrites OAuth return URLs to the anime callback. Other origins remain unchanged so CSRF checks can reject them. Authentication, CSRF validation, banned-account checks and the whitelist remain enforced by the backend. Never cache authentication or access-check responses. Direct connections remain supported during DNS transitions. Visitor-IP headers are trusted only from the published Cloudflare edge networks. The anime vhost does not inherit the manga Cloudflare-only connection ACL. Only frontend document POSTs redirect with 303 to a GET, allowing a browser to return from Cloudflare verification.

## Connecting an API later

Replace the preview adapter in `src/lib/anime.ts` with a typed provider. Keep anime IDs separate from manga IDs. Populate real metadata, episode lists, available video streams, subtitles and update timestamps. Connect actual playback before writing viewing progress. UI-only placeholders must not generate watching history or notifications.
