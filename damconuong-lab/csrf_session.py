"""Lay XSRF-TOKEN + dam_co_nuong_session, roi mo trang truyen bang cung session.

  GET /                         -> Set-Cookie
  GET /csrf-token               -> dong bo XSRF-TOKEN voi session
  GET /truyen/<slug>            -> gui lai dung 2 cookie, referer trang chu
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any

import requests

ORIGIN = "https://damconuong.cafe"
HOME = ORIGIN + "/"
CSRF_URL = ORIGIN + "/csrf-token"
DEFAULT_PAGE = ORIGIN + "/truyen/sextoy-ket-noi-khong-day"

COOKIE_NAMES = ("XSRF-TOKEN", "dam_co_nuong_session")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
)

_COMMON = {
    "accept-language": "vi;q=0.5",
    "sec-ch-ua": '"Brave";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-gpc": "1",
    "user-agent": UA,
}

HOME_HEADERS = {
    **_COMMON,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8",
    "priority": "u=0, i",
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
}

CSRF_HEADERS = {
    **_COMMON,
    "accept": "application/json",
    "cache-control": "no-cache",
    "pragma": "no-cache",
    "priority": "u=1, i",
    "referer": HOME,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
}

PAGE_HEADERS = {
    **_COMMON,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8",
    "priority": "u=0, i",
    "referer": HOME,
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "same-origin",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
}


def _token_from_body(body: str, content_type: str) -> str:
    text = body.strip()
    if not text:
        raise ValueError("empty /csrf-token body")
    if "json" in content_type or text[:1] in "{[":
        data: Any = json.loads(text)
        if isinstance(data, str) and data:
            return data
        if isinstance(data, dict):
            for key in ("token", "csrf_token", "csrfToken", "csrf"):
                value = data.get(key)
                if isinstance(value, str) and value:
                    return value
        raise ValueError("no CSRF token field in JSON")
    return text.strip('"')


def cookie_header(session: requests.Session) -> str:
    missing = [name for name in COOKIE_NAMES if not session.cookies.get(name)]
    if missing:
        raise ValueError("missing cookies: " + ", ".join(missing))
    return "; ".join(f"{name}={session.cookies.get(name)}" for name in COOKIE_NAMES)


def open_session(timeout: tuple[float, float] = (8, 20)) -> requests.Session:
    """GET / roi GET /csrf-token. Cookie jar chi giu cookie server Set-Cookie."""
    session = requests.Session()
    session.trust_env = False
    home = session.get(HOME, headers=HOME_HEADERS, timeout=timeout, allow_redirects=True)
    home.raise_for_status()
    csrf = session.get(CSRF_URL, headers=CSRF_HEADERS, timeout=timeout, allow_redirects=False)
    csrf.raise_for_status()
    _token_from_body(csrf.text, csrf.headers.get("Content-Type", ""))
    return session


def fetch_page(session: requests.Session, url: str, timeout: tuple[float, float] = (8, 20)) -> requests.Response:
    if not url.startswith(ORIGIN + "/"):
        raise ValueError("url must stay on " + ORIGIN)
    # Session gui san XSRF-TOKEN va dam_co_nuong_session. Khong gan them header Cookie.
    response = session.get(url, headers=PAGE_HEADERS, timeout=timeout, allow_redirects=True)
    response.raise_for_status()
    return response


def main() -> int:
    parser = argparse.ArgumentParser(description="Lay 2 cookie session roi mo trang truyen.")
    parser.add_argument("url", nargs="?", default=DEFAULT_PAGE, help="trang can mo sau khi co cookie")
    parser.add_argument("--out", help="luu HTML ra file")
    parser.add_argument("--cookies-only", action="store_true", help="chi in chuoi cookie, khong mo trang")
    args = parser.parse_args()

    session = open_session()
    try:
        header = cookie_header(session)
        print(header)
        if args.cookies_only:
            return 0
        page = fetch_page(session, args.url)
        print(f"status={page.status_code} bytes={len(page.content)} url={page.url}", file=sys.stderr)
        if args.out:
            with open(args.out, "w", encoding=page.encoding or "utf-8", newline="") as handle:
                handle.write(page.text)
            print(f"saved={args.out}", file=sys.stderr)
    except requests.RequestException as exc:
        print(f"request failed: {exc}", file=sys.stderr)
        return 1
    except (ValueError, json.JSONDecodeError, OSError) as exc:
        print(f"failed: {exc}", file=sys.stderr)
        return 1
    finally:
        session.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
