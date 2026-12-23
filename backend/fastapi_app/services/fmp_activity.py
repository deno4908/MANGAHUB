"""Private FapManga reader state. Atomic JSON files isolated by account or title."""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from threading import RLock
import time
from uuid import uuid4

from fastapi import HTTPException

from . import fmp_catalog as fmp
from .library_comments import Rating, ReadView

_lock = RLock()


def _verify(book, chapter=None):
    match = fmp.BOOK.fullmatch(book)
    token = fmp.TOKEN.fullmatch(chapter or "")
    if not match or (chapter and (not token or token[1] != match[1])):
        raise HTTPException(422)


def _file(kind, key):
    return fmp.root() / kind / (hashlib.sha256(key.encode()).hexdigest() + ".json")


@contextmanager
def _edit(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with _lock, path.with_suffix(".lock").open("a") as lock:
        if os.name == "posix":
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        data = fmp.read_json(path, {})
        yield data
        tmp = path.with_suffix(".tmp")
        try:
            tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf8")
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def history(owner, book=""):
    if book:
        _verify(book)
    data = fmp.read_json(_file("history", owner), {})
    if book:
        return [data[book]] if book in data else []
    return sorted(data.values(), key=lambda row: row["read_at"], reverse=True)


def save_progress(owner, data):
    if not data.manga_slug.startswith("fmp-"):
        raise HTTPException(422)
    book = "fmp:" + data.manga_slug[4:]
    _verify(book, data.chapter_id)
    stamp = min(datetime.now(timezone.utc), data.client_read_at.astimezone(timezone.utc)).isoformat(timespec="milliseconds")
    with _edit(_file("history", owner)) as records:
        if records.get(book, {}).get("read_at", "") <= stamp:
            records[book] = dict(data.model_dump(mode="json"), read_at=stamp, client_read_at=stamp,
                                 synced=True, manga_thumb=fmp.image_url(data.manga_thumb))
        return records[book]


def remove_history(owner, book):
    if book != "*":
        _verify(book)
    with _edit(_file("history", owner)) as records:
        if book == "*":
            records.clear()
        else:
            records.pop(book, None)
    return {"ok": True}


def summary():
    return fmp.read_json(fmp.root() / "summary.json", {})


def _stats(row, owner):
    scores = row.get("scores", {})
    return dict(rating_average=sum(scores.values()) / len(scores) if scores else 0, rating_count=len(scores),
                views=row.get("views", 0), my_score=scores.get(owner))


def activity(owner, book, data=None):
    _verify(book, data.chapter if isinstance(data, ReadView) else None)
    path = _file("activity", book)
    if data is None:
        return _stats(fmp.read_json(path, {}), owner)
    with _edit(path) as row:
        if isinstance(data, Rating):
            row.setdefault("scores", {})[owner] = data.score
        elif isinstance(data, ReadView):
            if data.page_seen > data.total or (data.progress < 15 and data.page_seen < min(2, data.total)):
                raise HTTPException(422)
            now = int(time.time())
            seen = {k:v for k,v in row.get("seen", {}).items() if v > now - 86400}
            key = owner + ":" + data.chapter
            if key not in seen:
                row["views"] = row.get("views", 0) + 1
                seen[key] = now
            row["seen"] = seen
        stats = _stats(row, owner)
        with _edit(fmp.root() / "summary.json") as counts:
            counts["fmp-" + book[4:]] = {k:v for k,v in stats.items() if k != "my_score"}
        return stats


def _votes(row, owner):
    voters = row.get("votes", {})
    mine = voters.get(owner, {})
    reactions = {}
    for vote in voters.values():
        if value := vote.get("emoji"):
            reactions[value] = reactions.get(value, 0) + 1
    return dict(likes=sum(bool(v.get("liked")) for v in voters.values()), is_liked=mine.get("liked", False),
                reactions=reactions, my_reaction=mine.get("emoji"))


def list_comments(owner, book, chapter, page):
    _verify(book, chapter)
    rows = fmp.read_json(_file("comments", book), {})
    roots = [r for r in rows.values() if not r["parent_id"] and (not chapter or r["chapter_id"] == chapter)]
    roots.reverse()
    def decorate(row):
        return dict({k:v for k,v in row.items() if k != "votes"}, replies=[], **_votes(row, owner))
    selected = {r["id"]: decorate(r) for r in roots[(page-1)*20:page*20]}
    for reply in rows.values():
        if reply["parent_id"] in selected:
            selected[reply["parent_id"]]["replies"].append(decorate(reply))
    return {"comments": list(selected.values()), "has_more": len(roots) > page*20}


def comment_action(user, book, action):
    owner = user["id"]
    _verify(book, action.chapter_id)
    content = action.content.strip()
    if not content and (action.op == "update" or (action.op == "create" and not action.image_url)):
        raise HTTPException(422)
    with _edit(_file("comments", book)) as rows:
        if action.op == "create":
            parent, chapter = action.parent_id, action.chapter_id
            if parent:
                root = rows.get(parent)
                if not root:
                    raise HTTPException(404)
                parent, chapter = root["parent_id"] or parent, root["chapter_id"]
            if action.image_url and sum(bool(r["image_url"]) for r in rows.values()) >= 32:
                raise HTTPException(507, "Attachment limit reached")
            cid = str(uuid4())
            rows[cid] = dict(id=cid, book=book, chapter_id=chapter, parent_id=parent, user_id=owner,
                             username=user.get("display_name") or user.get("username") or "Reader",
                             profile_username=user.get("username") or "", avatar=user.get("avatar_url") or "",
                             role=user.get("role") or "reader", content=content, image_url=action.image_url,
                             created_at=datetime.now(timezone.utc).isoformat())
            return {"comment": {"id": cid}}
        row = rows.get(action.id)
        if not row:
            raise HTTPException(404)
        if action.op in ("update", "delete"):
            if row["user_id"] != owner:
                raise HTTPException(403)
            if action.op == "delete":
                for key in [k for k,r in rows.items() if k == action.id or r["parent_id"] == action.id]:
                    del rows[key]
            else:
                row["content"] = content
            return {"ok": True}
        vote = row.setdefault("votes", {}).setdefault(owner, {})
        if action.op == "like":
            vote["liked"] = not vote.get("liked")
        else:
            if not action.emoji.strip():
                raise HTTPException(422)
            vote["emoji"] = None if vote.get("emoji") == action.emoji else action.emoji
        result = _votes(row, owner)
        return dict(result, selected_reaction=result["my_reaction"])
