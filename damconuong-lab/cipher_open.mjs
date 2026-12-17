// Collect chapter page URLs the source reader already returns to a browser session.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [decoderFile, cipherPath, chapterUrl, cookieFile] = process.argv.slice(2);
const origin = "https://damconuong.cafe";

globalThis.window = globalThis;
globalThis.self = globalThis;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    language: "vi",
    languages: ["vi", "en"],
    webdriver: false,
    platform: "Win32",
  },
});
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(chapterUrl) });
globalThis.document = {
  cookie: readFileSync(cookieFile, "utf8").trim(),
  referrer: chapterUrl,
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, getContext: () => null }),
};

function allowedPagesPath(token) {
  if (typeof token !== "string" || !token.startsWith("/mangas/") || token.includes("..") || token.includes("\\")) {
    return false;
  }
  try {
    const url = new URL(token, origin);
    return url.origin === origin && url.pathname.startsWith("/mangas/") && url.pathname.endsWith("/pages");
  } catch {
    return false;
  }
}

const decoder = (await import(pathToFileURL(decoderFile).href)).default;
if (!decoder || typeof decoder.open !== "function") {
  throw new Error("reader module has no open()");
}
const pages = await decoder.open(cipherPath, async (token) => {
  if (!allowedPagesPath(token)) {
    throw new Error("reader asked for an unexpected pages path");
  }
  const resp = await fetch(origin + "/_c" + token, {
    headers: {
      accept: "application/json",
      "x-requested-with": "XMLHttpRequest",
      referer: chapterUrl,
      "user-agent": globalThis.navigator.userAgent,
      cookie: globalThis.document.cookie,
    },
  });
  if (!resp.ok) {
    throw new Error("pages HTTP " + resp.status);
  }
  return resp.json();
});
if (!Array.isArray(pages) || !pages.length) {
  throw new Error("reader returned no pages");
}
const urls = [];
for (const item of pages) {
  const src = item && item.src;
  let parsed;
  try {
    parsed = new URL(src);
  } catch {
    continue;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search) {
    continue;
  }
  const key = typeof item.key === "string" && /^[A-Za-z0-9._-]{8,80}$/.test(item.key) ? item.key : "";
  urls.push({ src: parsed.href, key });
}
if (!urls.length) {
  throw new Error("reader returned no public image URLs");
}
process.stdout.write(JSON.stringify(urls));
