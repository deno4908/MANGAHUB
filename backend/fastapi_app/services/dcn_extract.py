"""Pure HTML -> public metadata. No network, browser or script execution."""
from decimal import Decimal
from itertools import chain
import json
import re
import unicodedata
from urllib.parse import parse_qsl, unquote, urljoin, urlsplit

from bs4 import BeautifulSoup

try:
    from lxml import etree, html as native_html
    HTML_PARSER = "lxml"
except ImportError:
    native_html = None
    HTML_PARSER = "html.parser"

ORIGIN = "https://damconuong.cafe"
LATEST = ORIGIN + "/tim-kiem?sort=-updated_at"
BOOK = re.compile(r"/truyen/([\w!-]{1,300})(?:/([a-zA-Z0-9_.-]+))?")
GENRE = re.compile(r"/the-loai/([a-zA-Z0-9_-]+)")
PAGINATION_LABEL = re.compile("pagination|phân trang", re.I)
REMOVED_TAGS = frozenset(("script", "style", "noscript", "template", "nav", "footer", "aside", "form"))
CHAPTER = re.compile(r"(?:chương|chapter|chap|ch)\s*[.:#-]?\s*(\d+(?:[.,]\d+)?)", re.I)
CTA_CHAPTER_LABELS = frozenset({
    "đọc từ đầu",
    "đọc mới nhất",
    "chương mới nhất",
    "đọc ngay",
    "xem tiếp",
})
STATUS_PATTERNS = (
    (re.compile(r"\b(?:đã\s+)?hoàn\s+thành\b|\bcompleted\b|\bfull\b", re.I), "Hoàn thành"),
    (re.compile(r"\bđang\s+tiến\s+hành\b|\bđang\s+cập\s+nhật\b|\bongoing\b", re.I), "Đang tiến hành"),
    (re.compile(r"\btạm\s+ngưng\b|\bdrop(?:ped)?\b|\bhiatus\b", re.I), "Tạm ngưng"),
)


def page_url(link, base=ORIGIN + "/"):
    """Accept only known public page shapes. Drop fragments, never identity tokens."""
    # Most links are already canonical. The same strict path expressions
    # exclude queries, escapes, credentials and foreign hosts on this path.
    if link and "%" in link:
        # Decode only the book segment. Reject encoded separators, dots and queries.
        path = link.removeprefix(ORIGIN)
        pieces = path.split("/")
        if path.startswith("/truyen/") and re.fullmatch(r"[\w!-]{1,300}", unquote(pieces[2])):
            pieces[2] = unquote(pieces[2])
            link = "/".join(pieces)
    if link and (base == ORIGIN + "/" or base.startswith(ORIGIN + "/")):
        path = link.removeprefix(ORIGIN) if link.startswith(ORIGIN + "/") else link
        book = BOOK.fullmatch(path)
        if (book and book[2] not in (".", "..")) or GENRE.fullmatch(path):
            return ORIGIN + path
    if not link or "\\" in link or any(ord(c) < 32 for c in link):
        return None
    try:
        url = urlsplit(urljoin(base, link.strip()))
    except ValueError:
        return None
    if url.scheme != "https" or url.netloc.lower() != urlsplit(ORIGIN).netloc:
        return None
    path = url.path.rstrip("/") or "/"
    if path == "/danh-sach" or path == "/" or GENRE.fullmatch(path):
        if url.query:
            params = parse_qsl(url.query, keep_blank_values=True)
            values = dict(params)
            if not params or len(values) != len(params) or values.keys() - {"sort", "page"}:
                return None
            if "sort" in values and (path == "/" or values["sort"] != "name"):
                return None
            if "page" in values and not re.fullmatch(r"[1-9]\d{0,4}", values["page"]):
                return None
            path += "?" + "&".join(k + "=" + values[k] for k in ("sort", "page") if k in values)
    elif url.query or not BOOK.fullmatch(path):
        return None
    return ORIGIN + path


def extract_genre_directory(html, base=ORIGIN + "/"):
    """Extract all public /the-loai/<slug> genre entries from any site page HTML."""
    soup = html if isinstance(html, BeautifulSoup) else BeautifulSoup(html, HTML_PARSER)
    return _directory_links(((a["href"], a) for a in soup.find_all("a", href=True)), base)


def _directory_links(links, base):
    found = {}
    for href, a in links:
        if "/the-loai/" not in href:
            continue
        target = page_url(href, base)
        if not target or "?" in target:
            continue
        m = GENRE.fullmatch(urlsplit(target).path)
        if not m:
            continue
        slug = m[1]
        name = label(a)
        if name and slug not in found:
            found[slug] = {"slug": slug, "name": name, "url": target}
    return list(found.values())


def media(link, base):
    """Resolve public links only. No image downloads or signed query strings."""
    if not link or "\\" in link:
        return None
    raw = link.strip()
    if raw.startswith("data:"):
        return None
    try:
        u = urlsplit(urljoin(base, raw))
        if u.scheme == "https" and u.hostname and not (u.username or u.password or u.query):
            return u._replace(fragment="").geturl()
    except ValueError:
        pass
    return None


def image(node, base):
    if node is None:
        return None
    for key in ("data-original", "data-src", "data-lazy-src", "src"):
        link = media(node.get(key), base)
        if link and not re.search(r"(?:placeholder|loading|no-cover)\.", link, re.I):
            return link
    return None


def label(node):
    if native_html and isinstance(node, native_html.HtmlElement):
        return " ".join(text.strip() for text in node.itertext() if text.strip())
    return " ".join(node.stripped_strings) if node else ""


def chapter_number(name, path):
    found = CHAPTER.search(name or "") or CHAPTER.search(path.rsplit("/", 1)[-1])
    return found[1].replace(",", ".") if found else None


def prefer_chapter(old, new):
    if not old or not old.get("number"):
        return new or old
    if not new or not new.get("number"):
        return old
    return max((old, new), key=lambda ch: Decimal(ch["number"]))


def _query_page_num(url):
    params = dict(parse_qsl(urlsplit(url).query))
    val = params.get("page")
    return int(val) if val and val.isdigit() else 1


def _extract_pagination(links, current_url):
    """Extract next_page and total_pages before <nav> elements are stripped."""
    current_parts = urlsplit(current_url)
    current_path = current_parts.path.rstrip("/") or "/"
    current_page = _query_page_num(current_url)
    current_sort = dict(parse_qsl(current_parts.query)).get("sort")
    next_page = None
    max_page = current_page

    for href, rels, a in links:
        target = page_url(href, current_url)
        if not target or target == current_url:
            continue
        t_parts = urlsplit(target)
        t_path = t_parts.path.rstrip("/") or "/"
        if t_path != current_path or dict(parse_qsl(t_parts.query)).get("sort") != current_sort:
            continue
        t_page = _query_page_num(target)
        if t_page > max_page:
            max_page = t_page
        text = label(a)
        if t_page == current_page + 1:
            next_page = target
        elif not next_page and ("next" in rels or text in ("Tiếp", "Trang sau", "›", "»")):
            next_page = target

    return next_page, (max_page if max_page > 1 else None)


def _extract_book_jsonld(soup):
    """Extract structured metadata from schema.org Book JSON-LD before removing <script>."""
    for script in soup.find_all("script", type="application/ld+json"):
        raw = script.string or script.get_text()
        if not raw or "Book" not in raw:
            continue
        try:
            payload = json.loads(raw)
        except (ValueError, TypeError):
            continue
        objs = payload if isinstance(payload, list) else [payload]
        for obj in objs:
            if isinstance(obj, dict) and obj.get("@type") == "Book":
                img = obj.get("image")
                if isinstance(img, dict):
                    img = img.get("url")
                elif isinstance(img, list) and img:
                    img = img[0] if isinstance(img[0], str) else None
                return {
                    "updated_at": (obj.get("dateModified") or obj.get("datePublished") or "").strip(),
                    "description": (obj.get("description") or "").strip(),
                    "image": img.strip() if isinstance(img, str) else None,
                }
    return {}


def _extract_status(root):
    hero = root.select_one(".md-hero, .manga-info, .detail-info") or root
    for node in hero.find_all(["span", "p", "div", "a", "li"], limit=80):
        text = label(node)
        if not text or len(text) > 40:
            continue
        for pat, normalized in STATUS_PATTERNS:
            if pat.fullmatch(text):
                return normalized
    return ""


def _extract_description(root, soup, ld_info):
    for cls in ("md-desc", "md-summary", "manga-description", "summary", "description"):
        node = root.find(class_=cls)
        if node:
            text = label(node)
            if len(text) >= 20:
                return text[:600]
    og_desc = soup.select_one('meta[property="og:description"]')
    if og_desc and og_desc.get("content"):
        return " ".join(og_desc["content"].split())[:600]
    if ld_info.get("description"):
        return " ".join(ld_info["description"].split())[:600]
    return ""


def _extract_chapter_title(root, soup):
    h1 = label(root.select_one("h1"))
    if h1:
        return h1
    hero_ch = root.select_one(".rd-hero-ch")
    if hero_ch:
        parts = [s.strip() for s in hero_ch.find_all(string=True, recursive=False) if s.strip()]
        if parts:
            return " ".join(parts)
        return label(hero_ch)
    og = soup.select_one('meta[property="og:title"]')
    if og and og.get("content"):
        return re.sub(r"\s*[-–|]\s*Dâm Cô Nương.*$", "", og["content"].strip(), flags=re.I)
    if soup.title and soup.title.string:
        return re.sub(r"\s*[-–|]\s*Dâm Cô Nương.*$", "", soup.title.string.strip(), flags=re.I)
    return ""


def _section(heading):
    if native_html and isinstance(heading, native_html.HtmlElement):
        return next(heading.iterancestors("section"), None)
    return heading.find_parent("section")


def latest_section(root):
    native = native_html and isinstance(root, native_html.HtmlElement)
    for heading in (root.iter("h1", "h2", "h3", "h4") if native else root.select("h1,h2,h3,h4")):
        name = unicodedata.normalize("NFC", label(heading)).casefold()
        if not re.search(r"\bmới cập nhật\b|\bvừa cập nhật\b", name):
            continue
        block = _section(heading)
        if block is not None and (block.xpath('.//a[contains(@href,"/truyen/")]') if native
                                  else block.select_one('a[href*="/truyen/"]')):
            return block
    return None


def _detail_fragment(html):
    """Keep the original detail parser but avoid building Python objects for the site shell."""
    if native_html is None or len(html) < 64_000:
        return html
    try:
        doc = native_html.document_fromstring(html, parser=native_html.HTMLParser(no_network=True))
        mains = doc.xpath("//main")
        if len(mains) != 1 or not mains[0].xpath(".//h1"):
            return html
        # Leave ambiguous layouts and access checks to the full parser.
        if doc.xpath('//*[@id="challenge-form" or @id="cf-challenge-running"] | //input[@required]'):
            return html
        main = mains[0]
        if any(n.tag in REMOVED_TAGS for n in main.iterancestors()):
            return html
        metadata = doc.xpath('//meta[starts-with(@property,"og:")] | //script[@type="application/ld+json"]')
        def serialize(node):
            return native_html.tostring(node, encoding="unicode", with_tail=False)
        head = "".join(serialize(node) for node in metadata)
        for node in list(main.iter(*REMOVED_TAGS)):
            node.drop_tree()
        return "<html><head>" + head + "</head><body>" + serialize(main) + "</body></html>"
    except (etree.LxmlError, ValueError):
        return html


def _soup_root(html, url, kind, genre_directory):
    if kind == "detail":
        html = _detail_fragment(html)
    soup = BeautifulSoup(html, HTML_PARSER)
    # Inspect the original tree before removing navigation and forms.
    discard = []
    restricted = False
    for node in soup.find_all(True):
        if node.name in REMOVED_TAGS:
            discard.append(node)
        if node.get("id") in ("challenge-form", "cf-challenge-running") or (
            node.name == "input" and node.has_attr("required") and node.get("type", "").lower() == "password"
        ):
            restricted = True
    if restricted and not soup.select_one("main h1, img.cover"):
        raise ValueError("Restricted page or challenge")

    # Capture structured data & pagination BEFORE stripping <script> and <nav>
    ld_info = _extract_book_jsonld(soup) if kind == "detail" else {}
    nav_next_page = total_pages = None
    if kind == "listing":
        nav = {id(a) for block in soup.find_all("nav", attrs={"aria-label": PAGINATION_LABEL})
               for a in block.find_all("a", href=True)}
        nav_next_page, total_pages = _extract_pagination(
            ((a["href"], a.get("rel") or [], a) for a in soup.find_all("a", href=True)
             if id(a) in nav or "page=" in a["href"] or "next" in (a.get("rel") or [])), url)
    if kind == "listing" and genre_directory is not None:
        # The directory lives in the navigation removed below. Reuse this
        # tree instead of parsing the same response a second time.
        genre_directory.extend(extract_genre_directory(soup, url))

    for node in discard:
        node.decompose()
    root = soup.find("main") or soup
    return soup, root, ld_info, nav_next_page, total_pages


def _listing_root(html, url, genre_directory):
    """Use one native tree for discovery, pagination and card data."""
    try:
        doc = native_html.document_fromstring(html, parser=native_html.HTMLParser(no_network=True))
    except etree.LxmlError as exc:
        raise ValueError("Invalid listing") from exc
    if doc.xpath('//*[@id="challenge-form" or @id="cf-challenge-running"]') or any(
        node.get("type", "").lower() == "password" for node in doc.xpath("//input[@required]")
    ):
        if not doc.xpath('//main//h1 | //img[contains(concat(" ",normalize-space(@class)," ")," cover ")]'):
            raise ValueError("Restricted page or challenge")
    anchors = doc.xpath("//a[@href]")
    nav = {a for block in doc.iter("nav") if PAGINATION_LABEL.search(block.get("aria-label", ""))
           for a in block.iter("a")}
    pagination = _extract_pagination(
        ((a.get("href"), a.get("rel", "").split(), a) for a in anchors
         if a in nav or "page=" in a.get("href") or "next" in a.get("rel", "").split()), url)
    if genre_directory is not None:
        genre_directory.extend(_directory_links(((a.get("href"), a) for a in anchors), url))
    for node in list(doc.iter(*REMOVED_TAGS)):
        node.drop_tree()
    return next(doc.iter("main"), doc), pagination


def parse(html, url, *, latest=False, genre_directory=None):
    # LATEST can only be supplied by the offline HTML importer. page_url()
    # and the HTTP client reject all /tim-kiem routes.
    url = LATEST if url in (LATEST, LATEST[len(ORIGIN):]) else page_url(url)
    if not url:
        raise ValueError("Unsupported source URL")
    match = BOOK.fullmatch(urlsplit(url).path)
    genre_match = GENRE.fullmatch(urlsplit(url).path) if not match else None
    kind = "listing" if not match else ("chapter" if match[2] else "detail")
    native = kind == "listing" and native_html is not None
    if native:
        root, (nav_next_page, total_pages) = _listing_root(html, url, genre_directory)
    else:
        soup, root, ld_info, nav_next_page, total_pages = _soup_root(html, url, kind, genre_directory)
    extra_sections = {}
    data = {"source": "damconuong", "adult": True, "kind": kind, "url": url}
    if kind == "listing":
        recent = latest_section(root) if latest else None
        if latest and url != LATEST and recent is None:
            raise ValueError("No verified latest section; refusing to substitute featured comics")
        if latest and recent is not None:
            for heading in (root.iter("h2") if native else root.select("h2")):
                name = unicodedata.normalize("NFC", label(heading)).casefold()
                group = {"truyện nhà làm": "house", "truyện hot ngày": "hot"}.get(name)
                block = _section(heading)
                if group and block is not None and block is not recent:
                    extra_sections[group] = block
            root = recent
        if genre_match:
            data["feed"] = "genre"
            data["genre_slug"] = genre_match[1]
        else:
            data["feed"] = "latest" if latest or url == LATEST else "catalog"
    if match:
        data["slug"] = match[1]

    if kind == "chapter":
        title = _extract_chapter_title(root, soup)
        chapter_data = dict(data, title=title, chapter=chapter_number(title, url))
        raw_imgs = []
        seen_src = set()
        for pos, img in enumerate(root.select(
            ".chapter-content img, .reading-detail img, .chapter-images img, "
            "#chapter-content img, #reader img, [data-page] img, img[data-page], img.chapter-img"
        )):
            if img.find_parent(["template", "aside"]) or img.find_parent(class_=re.compile(r"^(ad|ads|banner|advertisement|ads-grid)$")):
                continue
            # A mixed chapter cannot be treated as a complete list of images.
            # Skipping a page would also shift every subsequent progress index.
            if re.fullmatch(r"[A-Za-z0-9._-]{8,80}", img.get("data-scramble") or ""):
                return dict(chapter_data, pages=[], source_reader=True)
            src = image(img, url)
            if src and src not in seen_src:
                seen_src.add(src)
                idx_attr = img.get("data-index")
                sort_key = int(idx_attr) if (idx_attr is not None and str(idx_attr).isdigit()) else pos
                raw_imgs.append((sort_key, pos, src))
        raw_imgs.sort(key=lambda x: (x[0], x[1]))
        pages = [src for _, _, src in raw_imgs]
        if not pages:
            box = root.select_one("[data-cipher-path][data-cipher-decoder]")
            if box:
                locked = dict(chapter_data, pages=[], source_reader=True)
                cipher_path = (box.get("data-cipher-path") or "").strip().strip("/")
                decoder = box.get("data-cipher-decoder") or ""
                if cipher_path and ".." not in cipher_path and "\\" not in cipher_path and "://" not in cipher_path:
                    locked["cipher_path"] = cipher_path
                if re.fullmatch(r"/js/[A-Za-z0-9._-]+\.js\?id=[A-Za-z0-9]{4,32}", decoder):
                    locked["cipher_decoder"] = decoder
                return locked
            raise ValueError("No public image links in static reader HTML")
        return dict(chapter_data, pages=pages)

    books, chapters, next_page = {}, {}, nav_next_page
    use_structured_chapters = False

    # Real damconuong.cafe detail pages have a dedicated #md-chapter-list container
    if kind == "detail":
        structured_chapters = root.select("#md-chapter-list a.md-ch[href]")
        if structured_chapters:
            for a in structured_chapters:
                target = page_url(a["href"], url)
                if not target or target == url:
                    continue
                part = BOOK.fullmatch(urlsplit(target).path)
                if not part:
                    continue
                slug, chapter = part.groups()
                if slug != match[1] or not chapter:
                    continue
                ch_title_node = a.find(class_="md-ch-title")
                name = label(ch_title_node) or a.get_text(" ", strip=True) or chapter
                meta_span = a.select_one(".md-ch-meta > span:not(.md-ch-views)")
                updated_label = label(meta_span) if meta_span else ""
                chapters.setdefault(target, {
                    "name": name,
                    "number": chapter_number(name, target),
                    "url": target,
                    "updated_label": updated_label,
                })
            if chapters:
                use_structured_chapters = True

    # Extract card-level updated labels on real listing pages (.manga-vertical)
    card_updated = {}
    card_labels = {}
    groups = {}
    if kind == "listing":
        for group, card in ((key, node) for key, part in [("latest", root), *extra_sections.items()]
                            for node in (part.find_class("manga-vertical") if native else part.find_all(class_="manga-vertical"))):
            a_book = (next((a for a in card.iter("a") if "/truyen/" in a.get("href", "")), None)
                      if native else card.find("a", href=re.compile("/truyen/")))
            if a_book is None:
                continue
            t = page_url(a_book.get("href"), url)
            if not t:
                continue
            p = BOOK.fullmatch(urlsplit(t).path)
            if not p:
                continue
            slug = p[1]
            groups.setdefault(slug, set()).add(group)
            # Only attributes of this card belong to the book. The navigation
            # and the genre directory elsewhere on the page are unrelated.
            for link in (card.iter("a") if native else card.find_all("a", href=True)):
                href = link.get("href", "").removeprefix(ORIGIN)
                if not re.fullmatch(r"/(?:the-loai|tag)/[^/?#]+/?", href):
                    continue
                text = label(link)
                if text and len(text) <= 80:
                    field = "genres" if href.startswith("/the-loai/") else "card_tags"
                    values = card_labels.setdefault(slug, {}).setdefault(field, [])
                    if text not in values:
                        values.append(text)
            # The relative updated time span sits next to h4 inside the card footer
            if native:
                timestamps = card.xpath(
                    './/*[contains(concat(" ",normalize-space(@class)," ")," p-3 ")]'
                    '//span[contains(concat(" ",normalize-space(@class)," ")," whitespace-nowrap ")]'
                    ' | .//*[contains(concat(" ",normalize-space(@class)," ")," p-3 ")]'
                    '//*[contains(concat(" ",normalize-space(@class)," ")," text-gray-400 ")]//span')
                time_node = timestamps[0] if timestamps else None
            else:
                time_node = card.select_one(".p-3 span.whitespace-nowrap, .p-3 .text-gray-400 span")
            if time_node is not None:
                card_updated.setdefault(slug, label(time_node))

    if not use_structured_chapters:
        for a in chain.from_iterable(part.xpath(".//a[@href]") if native else part.find_all("a", href=True)
                                     for part in (root, *extra_sections.values())):
            target = page_url(a.get("href"), url)
            if not target or target == url:
                continue
            part = BOOK.fullmatch(urlsplit(target).path)
            name = label(a) or a.get("title", "").strip()
            if not part:
                if not next_page and ("next" in (a.get("rel") or []) or name in ("Tiếp", "Trang sau", "›", "»")):
                    next_page = target
                continue
            slug, chapter = part.groups()
            if kind == "detail":
                if slug == match[1] and chapter:
                    if target not in chapters:
                        chapters[target] = {
                            "name": name or chapter,
                            "number": chapter_number(name, target),
                            "url": target,
                        }
                    else:
                        # Replace generic CTA text ("Đọc từ đầu", "Đọc mới nhất") if a real chapter label appears
                        existing_low = chapters[target]["name"].casefold()
                        if existing_low in CTA_CHAPTER_LABELS and name and name.casefold() not in CTA_CHAPTER_LABELS:
                            chapters[target]["name"] = name
                            chapters[target]["number"] = chapter_number(name, target)
                continue
            book = books.setdefault(slug, {
                "slug": slug,
                "title": "",
                "url": ORIGIN + "/truyen/" + slug,
                "cover_url": None,
                "latest_chapter": None,
                "updated_label": card_updated.get(slug, ""),
            })
            if chapter:
                candidate = {"name": name or chapter, "number": chapter_number(name, target), "url": target}
                book["latest_chapter"] = prefer_chapter(book["latest_chapter"], candidate)
            else:
                img = a.find(".//img") if native else a.find("img")
                if img is not None:
                    book["cover_url"] = book["cover_url"] or image(img, url)
                    book["title"] = book["title"] or img.get("alt", "").strip()
                heading = (next(a.iterancestors("h2", "h3", "h4"), None) if native else a.find_parent(["h2", "h3", "h4"]))
                if name and (not book["title"] or heading is not None or img is None):
                    book["title"] = name

    if kind == "listing":
        items = []
        for book in books.values():
            if not book["title"]:
                continue
            book.update(card_labels.get(book["slug"], {}))
            if not book.get("updated_label"):
                book.pop("updated_label", None)
            items.append(book)
        if not items:
            raise ValueError("No valid books in listing")
        out = dict(data, items=items, next_page=next_page)
        if extra_sections:
            for book in items:
                book["groups"] = sorted(groups.get(book["slug"], {"latest"}))
            out["items"] = [book for book in items if "latest" in book["groups"]]
            out["extras"] = [book for book in items if "latest" not in book["groups"]]
        if total_pages is not None:
            out["total_pages"] = total_pages
        # Read the source's result count only on the first directory page.
        # A missing or inconsistent label falls back to the existing tail lookup.
        if (genre_match or urlsplit(url).path == "/danh-sach") and _query_page_num(url) == 1:
            for paragraph in (root.iter("p") if native else root.find_all("p")):
                count = re.fullmatch(r"Tìm thấy ([0-9]{1,9}|[0-9]{1,3}(?:\.[0-9]{3}){1,2}) truyện",
                                     label(paragraph), re.IGNORECASE)
                if count:
                    total = int(count[1].replace(".", ""))
                    pages = total_pages or 1
                    if (pages == 1 and total == len(items)) or (pages > 1 and (pages - 1) * len(items) < total <= pages * len(items)):
                        out["total_items"] = total
                    break
        return out

    def meta(key):
        node = soup.find("meta", property="og:" + key)
        return node.get("content", "").strip() if node else ""

    title = label(root.find("h1")) or meta("title")
    if not title or not chapters:
        raise ValueError("Missing title or chapter links; check access and page layout")
    cover = media(meta("image"), url) or media(ld_info.get("image"), url) or image(root.select_one("img.cover, .cover-frame img"), url)
    genres = list(dict.fromkeys(label(a) for a in root.select('a[href*="/the-loai/"]') if label(a)))
    status = _extract_status(root)
    description = _extract_description(root, soup, ld_info)
    updated_at = ld_info.get("updated_at", "")
    result = dict(data, title=title, cover_url=cover, genres=genres, chapters=list(chapters.values()))
    card_tags = list(dict.fromkeys(label(a) for a in root.select('dd a[href*="/tag/"]') if label(a)))
    if card_tags:
        result["card_tags"] = card_tags
    uploader = root.select_one(".md-uploader strong")
    if uploader and label(uploader):
        result["uploader"] = label(uploader)
        result["translator"] = bool(root.select_one(".md-uploader .md-role-translator"))
    authors = []
    for field in root.select("dt"):
        if label(field).strip(" :").casefold() == "tác giả":
            value = field.find_next_sibling("dd")
            if value:
                authors.extend([label(a) for a in value.select("a")] or [label(value)])
    if authors:
        result["authors"] = list(dict.fromkeys(a for a in authors if a and a.casefold() not in
                                               {"đang cập nhật", "chưa rõ", "unknown", "n/a", "-"}))
    if status:
        result["status"] = status
    if description:
        result["description"] = description
    if updated_at:
        result["updated_at"] = updated_at
    return result
