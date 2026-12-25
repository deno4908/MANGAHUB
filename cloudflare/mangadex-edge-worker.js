const MANGADEX_API = "https://api.mangadex.org";
const QQ_PREFIX = "/api/truyenqq-edge";
const QQ_SOURCE = "https://truyenqqko.com";
const SITE_ACCESS_URL = "https://api.mangahub.art/api/site-access";

async function checkSiteAccess(request, env) {
  let failure = 'network';
  try {
    const authorization = request.headers.get('Authorization');
    const accessOptions = {
      headers: { Accept: 'application/json', 'User-Agent': 'MangaHub-Access-Relay/1.0', ...(authorization ? { Authorization: authorization } : {}) },
      redirect: 'manual', signal: AbortSignal.timeout(6000),
    };
    const cloudOrigins = ['https://mangahub.cloud', 'https://standby.mangahub.cloud', 'https://anime.mangahub.cloud'];
    const cloudHosts = ['mangahub.cloud', 'standby.mangahub.cloud', 'api.mangahub.cloud', 'anime.mangahub.cloud'];
    const accessUrl = cloudHosts.includes(new URL(request.url).hostname) || cloudOrigins.includes(request.headers.get('Origin'))
      ? 'https://api.mangahub.cloud/api/site-access' : SITE_ACCESS_URL;
    const response = env?.ACCESS_ROUTER ? await env.ACCESS_ROUTER.fetch(new Request(accessUrl,accessOptions)) : await fetch(accessUrl,accessOptions);
    // An edge challenge is not a decision by our access policy. Keep access
    // closed without telling an approved reader that their grant was revoked.
    if (response.headers.get('cf-mitigated') === 'challenge' ||
        ([401, 403].includes(response.status) && response.headers.get('Content-Type')?.includes('text/html'))) {
      failure = 'edge-challenge';
      await response.body?.cancel();
      throw new Error('Access endpoint challenged');
    }
    if (response.status === 401 || response.status === 403) {
      const denied = await response.json().catch(() => null);
      const reason = ({ COUNTRY_NOT_SUPPORTED: 'country', ACCESS_TICKET_REVOKED: 'ticket',
        WHITELIST_REQUIRED: 'whitelist' })[denied?.code] || 'authentication';
      return json({ code: 'WHITELIST_REQUIRED', detail: 'Bạn không nằm trong whitelist của website.' }, 403, {
        'Cache-Control': 'no-store', 'X-Site-Access-Error': 'http-' + response.status,
        'X-Site-Access-Denial': reason,
      });
    }
    failure = 'http-' + response.status;
    if (!response.ok) throw new Error('Access policy unavailable');
    failure = 'invalid-json';
    const policy = await response.json();
    failure = 'invalid-policy';
    if (typeof policy.enabled !== 'boolean' || typeof policy.allowed !== 'boolean') throw new Error('Invalid access policy');
    if (!policy.allowed) return json({ code: 'WHITELIST_REQUIRED', detail: policy.message }, 403, { 'Cache-Control': 'no-store', 'X-Site-Access-Error': policy.authenticated ? 'policy-authenticated' : 'policy-anonymous' });
    return null;
  } catch {
    return json({ error: 'Không thể kiểm tra quyền truy cập.' }, 503, { 'Cache-Control': 'no-store', 'X-Site-Access-Error': failure });
  }
}
const QQ_PAGES = /^\/(?:doc-truyen|tim-kiem-nang-cao|truyen-moi-cap-nhat|truyen-tranh-moi|truyen-hoan-thanh|truyen-yeu-thich|truyen-dich-qq|top-ngay|top-tuan|top-thang|the-loai|tac-gia|truyen-tranh)(?:\/[a-zA-Z0-9._-]+)*$/;

// Cache outages must not discard an otherwise successful source response.
async function readCache(cache, key) {
  try { return await cache?.match(key); } catch { return undefined; }
}

async function writeCache(cache, key, value, ctx) {
  if (!cache) return;
  const save = async () => {
    try { await cache.put(key, value.clone()); } catch { /* optional */ }
  };
  if (ctx?.waitUntil) ctx.waitUntil(save());
  else await save();
}

const QQ_HOST = /^truyenqq[a-z0-9]{0,8}\.(?:com|net|org|vn|com\.vn)$/;
let migration;

function movedOrigin(response, path) {
  if (![301, 302, 307, 308].includes(response.status)) return null;
  try {
    const next = new URL(response.headers.get("Location"));
    if (next.protocol === "https:" && !next.port && !next.username && !next.password &&
        QQ_HOST.test(next.hostname) && next.pathname === path && !next.hash) return next.origin;
  } catch { /* missing or relative Location */ }
  return null;
}

function validQQPage(html, search) {
  return !/cf-chl-|challenge-platform|Just a moment/i.test(html) &&
    (search ? /search_info|no_result/.test(html) : /list_grid|book_info|chapter_content|<sitemapindex|<urlset/.test(html));
}

export async function fetchQQOrigin(path, query, body, env) {
  const search = path === "/frontend/search/search";
  const validPath = QQ_PAGES.test(path) || /^\/sitemap(?:-[a-zA-Z0-9-]+)?\.xml$/.test(path);
  if ((!search && !validPath) || query.length > 2048 || (query && !query.startsWith("?")) ||
      (body && (!search || body.length > 2048))) throw new Error("Invalid QQ source request");
  if (path.split("/").some(part => part === "." || part === "..")) throw new Error("Invalid QQ path");
  const primary = env?.TRUYENQQ_HOST && QQ_HOST.test(env.TRUYENQQ_HOST)
    ? "https://" + env.TRUYENQQ_HOST : QQ_SOURCE;
  let origin = migration?.primary === primary && migration.until > Date.now() ? migration.origin : primary;
  const signal = AbortSignal.timeout(15000);
  const load = host => fetch(host + path + query, {
    method: search ? "POST" : "GET", redirect: "manual", body,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "vi,en;q=0.7", Referer: host + "/",
      ...(search ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    signal,
  });
  let upstream;
  try {
    upstream = await load(origin);
  } catch (error) {
    if (origin !== primary) migration = undefined;
    throw error;
  }
  const next = movedOrigin(upstream, path);
  // Never follow a reader-controlled redirect. Confirm a site-wide move on
  // a fixed, query-free listing before sending the original path or form.
  if (next && next !== origin && origin === primary) {
    const listing = "/doc-truyen";
    const confirmation = path === listing && !query ? upstream :
      await fetch(primary + listing, { redirect: "manual", signal });
    const confirmed = movedOrigin(confirmation, listing) === next;
    if (confirmation !== upstream) await confirmation.body?.cancel();
    if (confirmed) {
      await upstream.body?.cancel();
      origin = next;
      upstream = await load(origin);
    }
  }
  let html = await upstream.text();
  if (origin === next && upstream.status === 200 && validQQPage(html, search)) {
    migration = { primary, origin, until: Date.now() + 600_000 };
  } else if (origin !== primary && (next || upstream.status >= 500)) {
    migration = undefined;
  }
  if (origin !== QQ_SOURCE) {
    // Preserve the backend's canonical identifiers and signature input.
    // Image and asset URLs must keep their actual CDN host.
    const escaped = new URL(origin).hostname.replaceAll(".", "\\.");
    html = html.replace(new RegExp("(?:https?:)?//" + escaped +
      "(?=/(?:truyen-tranh/|the-loai/|tac-gia/|sitemap[.-]))", "gi"), QQ_SOURCE);
  }
  const headers = new Headers(upstream.headers);
  headers.delete("Location");
  headers.delete("X-TruyenQQ-Proof");
  if (upstream.status === 403) {
    const blocked = /cf-chl-|challenge-platform|Just a moment/i.test(html) ? "challenge"
      : /cf-error-details|Attention Required|Cloudflare Ray ID/i.test(html) ? "cloudflare-block"
        : /403 Forbidden/i.test(html) ? "origin-forbidden" : "source-denied";
    headers.set("X-TruyenQQ-Block", blocked);
  }
  return { status: upstream.status, headers: [...headers], body: html };
}

function qqFreshSeconds(path) {
  return /^\/(?:doc-truyen|truyen-moi-cap-nhat|tim-kiem-nang-cao)(?:[/?]|$)/.test(path) ? 30 : 120;
}

export async function qqSourceProof(path, keyword, observed, html, secret, now = Math.floor(Date.now() / 1000)) {
  const expires = observed + qqFreshSeconds(path);
  if (typeof secret !== 'string' || secret.length < 32 || !Number.isInteger(observed) ||
      observed > now + 30 || expires <= now) return null;
  const bytes = new TextEncoder().encode(html);
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) return null;
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
  const raw = new TextEncoder().encode(JSON.stringify({ v: 1, path, keyword: keyword || '',
    observed, expires, sha256: sha }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, raw));
  const encode = value => btoa(String.fromCharCode(...value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return encode(raw) + '.' + encode(signature);
}

async function qqSource(request, url, env, ctx) {
  const path = url.pathname.slice(QQ_PREFIX.length);
  const search = path === "/frontend/search/search";
  const listing = QQ_PAGES.test(path) || /^\/sitemap(?:-[a-zA-Z0-9-]+)?\.xml$/.test(path);
  if ((!search && !listing) || url.search.length > 2048) return json({ error: "Not found" }, 404);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
    "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400",
  } });
  if (request.method !== (search ? "POST" : "GET")) return json({ error: "Method not allowed" }, 405);

  let body;
  if (search) {
    const reader = request.body?.getReader();
    const chunks = [];
    let size = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2048) { await reader.cancel(); return json({ error: "Search too long" }, 413); }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    const keyword = (form.get("search") || "").trim();
    if (!keyword || keyword.length > 200) return json({ error: "Invalid search" }, 400);
    body = new URLSearchParams({ search: keyword, type: "0" }).toString();
  }

  const cache = globalThis.caches?.default;
  const cacheUrl = new URL(url);
  if (search) cacheUrl.searchParams.set("qq_search", new URLSearchParams(body).get("search"));
  const cacheKey = new Request(cacheUrl, { method: "GET" });
  const serve = async (response, hit, sourceText) => {
    const headers = new Headers(response.headers);
    let responseBody = response.body;
    headers.set("Cache-Control", "no-store");
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("X-TruyenQQ-Cache", hit ? "HIT" : "MISS");
    headers.set('Access-Control-Expose-Headers', 'X-TruyenQQ-Proof');
    // Carry the existing successful response to the backend, rather than
    // assuming Cache API data is replicated between the reader and the VPS.
    // A signed snapshot does not grant access: the API authorizes its reader.
    if (env?.QQ_RECOVERY_SECRET && response.status === 200) {
      const html = sourceText ?? await response.text();
      if (sourceText === undefined) responseBody = html;
      const valid = search ? /search_info|no_result/.test(html) : /list_grid|book_info|chapter_content/.test(html);
      if (valid && !/cf-chl-|challenge-platform|Just a moment/i.test(html)) {
        const proof = await qqSourceProof(path + url.search,
          search ? new URLSearchParams(body).get('search') : '',
          Number(headers.get('X-TruyenQQ-Observed')), html, env.QQ_RECOVERY_SECRET);
        if (proof) headers.set('X-TruyenQQ-Proof', proof);
      }
    }
    return new Response(responseBody, { status: response.status, headers });
  };
  const cached = await readCache(cache, cacheKey);
  const observed = Number(cached?.headers.get('X-TruyenQQ-Observed'));
  const nearExpiry = env?.QQ_RECOVERY_SECRET && observed > 0 &&
    observed + qqFreshSeconds(path) - Math.floor(Date.now() / 1000) <= 5;
  if (cached && !nearExpiry) return serve(cached, true);

  try {
    const result = await fetchQQOrigin(path, url.search, body, env);
    const headers = new Headers(result.headers);
    headers.set("Cache-Control", `public, max-age=${qqFreshSeconds(path)}`);
    headers.set("X-TruyenQQ-Relay", "1");
    headers.set("X-TruyenQQ-Colo", request.cf?.colo || "-");
    headers.set('X-TruyenQQ-Observed', String(Math.floor(Date.now() / 1000)));
    headers.delete("Set-Cookie");
    headers.delete("Expires");
    headers.delete("Pragma");
    headers.delete("Content-Encoding");
    headers.delete("Content-Length");
    const html = result.body;
    const value = new Response(html, { status: result.status, headers });
    // A browser and the backend can share valid public source pages. Never
    // preserve a challenge/error page, an authenticated response, or cookies.
    if (result.status === 200 && validQQPage(html, search)) await writeCache(cache, cacheKey, value, ctx);
    return serve(value, false, html);
  } catch {
    return json({ error: "Source unavailable" }, 502, { "Cache-Control": "no-store" });
  }
}
const CHAPTER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=20, s-maxage=20",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== 'OPTIONS' && (url.pathname.startsWith(QQ_PREFIX + '/') || url.pathname.startsWith('/api/mangadex-edge/chapter/'))) {
      const denied = await checkSiteAccess(request, env);
      if (denied) return denied;
    }
    if (url.pathname.startsWith(QQ_PREFIX + "/")) return qqSource(request, url, env, ctx);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

    const prefix = "/api/mangadex-edge/chapter/";
    if (!url.pathname.startsWith(prefix)) return json({ error: "Not found" }, 404);

    const chapterId = url.pathname.slice(prefix.length).trim();
    if (!CHAPTER_ID_RE.test(chapterId)) return json({ error: "Invalid chapter ID" }, 400);

    const cache = globalThis.caches?.default;
    const cacheKey = new Request(`${url.origin}${prefix}${chapterId}`, { method: "GET" });
    const cached = await readCache(cache, cacheKey);
    if (cached) {
      const response = new Response(cached.body, cached);
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }

    const upstream = await fetch(`${MANGADEX_API}/at-home/server/${chapterId}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "MangaHub-Edge/1.0",
      },
      cf: {
        cacheTtl: 20,
        cacheEverything: true,
      },
    });

    if (!upstream.ok) {
      return json({ error: `MangaDex HTTP ${upstream.status}` }, upstream.status);
    }

    const payload = await upstream.json();
    const response = json(payload);
    await writeCache(cache, cacheKey, response, ctx);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  },
};
