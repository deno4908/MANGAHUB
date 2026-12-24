"""User activity only. The private catalog never enters public social/history queries."""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import sqlite3
import time
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, Field

from .private_library import BOOK, TOKEN, image_url, library_path
from .dcn_live import chapter_path


@contextmanager
def _store():
    folder = library_path().parent / "preferences"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(folder / "activity.sqlite3", timeout=4)
    try:
        db.row_factory = sqlite3.Row
        db.executescript("""
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS ratings(
                book TEXT, owner TEXT, score INTEGER NOT NULL, PRIMARY KEY(book,owner));
            CREATE TABLE IF NOT EXISTS chapter_views(
                book TEXT, owner TEXT, chapter TEXT, seen INTEGER, hits INTEGER, PRIMARY KEY(book,owner,chapter));
            CREATE TABLE IF NOT EXISTS progress(
                owner TEXT, book TEXT, stamp TEXT, payload TEXT, PRIMARY KEY(owner,book));
            CREATE INDEX IF NOT EXISTS by_reader ON progress(owner,stamp DESC);
            CREATE TABLE IF NOT EXISTS comments(
                id TEXT PRIMARY KEY, book TEXT NOT NULL, chapter_id TEXT,
                parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
                user_id TEXT, username TEXT, profile_username TEXT, avatar TEXT,
                content TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS by_book ON comments(book,parent_id,created_at DESC);
            CREATE TABLE IF NOT EXISTS attachments(
                comment TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE, image TEXT);
            CREATE TABLE IF NOT EXISTS votes(
                comment TEXT REFERENCES comments(id) ON DELETE CASCADE, owner TEXT,
                liked INTEGER DEFAULT 0, emoji TEXT, PRIMARY KEY(comment,owner));
        """)
        with db:
            yield db
    finally:
        db.close()


def _validate(book, chapter=None):
    if not BOOK.fullmatch(book):
        raise HTTPException(422)
    if chapter:
        if not TOKEN.fullmatch(chapter):
            raise HTTPException(422)
        if chapter.startswith("dcn-p-") and not chapter_path(chapter).startswith("/truyen/" + book + "/"):
            raise HTTPException(422)


class Progress(BaseModel):
    manga_slug: str = Field(max_length=304)
    manga_title: str = Field(max_length=1000)
    manga_thumb: str = Field(default="", max_length=2048)
    chapter_id: str = Field(min_length=1, max_length=508)
    chapter_name: str = Field(default="", max_length=1000)
    page: int = Field(ge=0, le=100000)
    pageOffset: float = Field(default=0, ge=0, le=1)
    progress: float = Field(ge=0, le=100)
    client_read_at: datetime


def history(owner, book=""):
    sql, args = "SELECT payload FROM progress WHERE owner=?", [owner]
    if book:
        _validate(book)
        sql += " AND book=?"
        args.append(book)
    with _store() as db:
        return [json.loads(r[0]) for r in db.execute(sql + " ORDER BY stamp DESC", args)]


def save_progress(owner, data):
    if not data.manga_slug.startswith("dcn-"):
        raise HTTPException(422)
    book = data.manga_slug[4:]
    _validate(book, data.chapter_id)
    stamp = min(datetime.now(timezone.utc), data.client_read_at.astimezone(timezone.utc)).isoformat(timespec="milliseconds")
    row = dict(data.model_dump(mode="json"), read_at=stamp, client_read_at=stamp, synced=True,
               manga_thumb=image_url(data.manga_thumb))
    with _store() as db:
        db.execute("""INSERT INTO progress VALUES (?,?,?,?) ON CONFLICT(owner,book)
            DO UPDATE SET stamp=excluded.stamp,payload=excluded.payload WHERE excluded.stamp>=progress.stamp""",
            (owner, book, stamp, json.dumps(row, ensure_ascii=False)))
        return json.loads(db.execute("SELECT payload FROM progress WHERE owner=? AND book=?", (owner, book)).fetchone()[0])


def remove_history(owner, book):
    with _store() as db:
        if book == "*":
            db.execute("DELETE FROM progress WHERE owner=?", (owner,))
        else:
            _validate(book)
            db.execute("DELETE FROM progress WHERE owner=? AND book=?", (owner, book))
    return {"ok": True}


class CommentAction(BaseModel):
    op: Literal["create", "update", "delete", "like", "reaction"]
    id: str = Field(default="", max_length=36)
    content: str = Field(default="", max_length=5000)
    chapter_id: str | None = Field(default=None, max_length=508)
    parent_id: str | None = Field(default=None, max_length=36)
    emoji: str = Field(default="", max_length=16)
    image_url: str | None = Field(default=None, max_length=350000, pattern=r"^data:image/jpeg;base64,/9j/[A-Za-z0-9+/]+=*$")


def _votes(db, cid, owner):
    likes, mine, reactions, selected = 0, False, {}, None
    for row in db.execute("SELECT * FROM votes WHERE comment=?", (cid,)):
        emoji = row["emoji"]
        if emoji:
            reactions[emoji] = reactions.get(emoji, 0) + 1
        likes += row["liked"]
        if row["owner"] == owner:
            mine, selected = bool(row["liked"]), emoji
    return dict(likes=likes, is_liked=mine, reactions=reactions, my_reaction=selected)


def list_comments(owner, book, chapter, page):
    _validate(book, chapter)
    with _store() as db:
        roots = db.execute("""SELECT * FROM comments WHERE book=? AND parent_id IS NULL
            AND (?='' OR chapter_id=?) ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET ?""",
            (book, chapter, chapter, (page - 1) * 20)).fetchall()
        def decorate(row):
            attachment = db.execute("SELECT image FROM attachments WHERE comment=?", (row["id"],)).fetchone()
            return dict(row, role="admin", image_url=attachment[0] if attachment else None,
                        replies=[], **_votes(db, row["id"], owner))
        results = [decorate(r) for r in roots[:20]]
        for row in results:
            row["replies"] = [decorate(reply) for reply in db.execute(
                "SELECT * FROM comments WHERE book=? AND parent_id=? ORDER BY created_at,id", (book, row["id"]))]
        return {"comments": results, "has_more": len(roots) > 20}


def comment_action(user, book, action):
    owner = user["id"]
    _validate(book, action.chapter_id)
    content = action.content.strip()
    if not content and (action.op == "update" or (action.op == "create" and not action.image_url)):
        raise HTTPException(422)
    with _store() as db:
        db.execute("BEGIN IMMEDIATE")
        if action.op == "create":
            parent, chapter = action.parent_id, action.chapter_id
            if parent:
                root = db.execute("SELECT * FROM comments WHERE id=? AND book=?", (parent, book)).fetchone()
                if not root:
                    raise HTTPException(404)
                parent, chapter = root["parent_id"] or parent, root["chapter_id"]
            cid = str(uuid4())
            db.execute("INSERT INTO comments VALUES (?,?,?,?,?,?,?,?,?,?)",
                       (cid, book, chapter, parent, owner, user.get("display_name") or user.get("username") or "Admin",
                        user.get("username") or "", user.get("avatar_url") or "", content, datetime.now(timezone.utc).isoformat()))
            if action.image_url:
                if db.execute("SELECT count(*) FROM attachments").fetchone()[0] >= 500:
                    raise HTTPException(507, "Private attachment limit reached")
                db.execute("INSERT INTO attachments VALUES (?,?)", (cid, action.image_url))
            return {"comment": {"id": cid}}
        cid = action.id
        row = db.execute("SELECT user_id FROM comments WHERE id=? AND book=?", (cid, book)).fetchone()
        if not row:
            raise HTTPException(404)
        if action.op in ("update", "delete"):
            if row["user_id"] != owner:
                raise HTTPException(403)
            if action.op == "delete":
                db.execute("DELETE FROM comments WHERE id=?", (cid,))
            else:
                db.execute("UPDATE comments SET content=? WHERE id=?", (content, cid))
            return {"ok": True}
        db.execute("INSERT OR IGNORE INTO votes(comment,owner) VALUES (?,?)", (cid, owner))
        if action.op == "like":
            db.execute("UPDATE votes SET liked=1-liked WHERE comment=? AND owner=?", (cid, owner))
        else:
            if not action.emoji.strip():
                raise HTTPException(422)
            db.execute("""UPDATE votes SET emoji=CASE WHEN emoji=? THEN NULL ELSE ? END
                       WHERE comment=? AND owner=?""", (action.emoji, action.emoji, cid, owner))
        result = _votes(db, cid, owner)
        return dict(result, selected_reaction=result["my_reaction"])


class Rating(BaseModel):
    score: int = Field(ge=1, le=5)


class ReadView(BaseModel):
    chapter: str = Field(min_length=1, max_length=508)
    elapsed: int = Field(ge=12)
    progress: int = Field(ge=0, le=100)
    page_seen: int = Field(ge=1)
    total: int = Field(ge=1, le=100000)


def _stats(db, owner, book):
    result = db.execute('''SELECT avg(score),count(*),max(CASE WHEN owner=? THEN score END)
                          FROM ratings WHERE book=?''', (owner, book)).fetchone()
    views = db.execute("SELECT sum(hits) FROM chapter_views WHERE book=?", (book,)).fetchone()[0]
    return dict(rating_average=result[0] or 0, rating_count=result[1], my_score=result[2], views=views or 0)


def card_activity(owner, books):
    """One connection for the small set of details in an authorized card batch."""
    with _store() as db:
        return {book: _stats(db, owner, book) for book in books}


def activity(owner, book, data=None):
    _validate(book, data.chapter if isinstance(data, ReadView) else None)
    with _store() as db:
        if isinstance(data, Rating):
            db.execute('''INSERT INTO ratings VALUES (?,?,?) ON CONFLICT(book,owner)
                          DO UPDATE SET score=excluded.score''', (book, owner, data.score))
        elif isinstance(data, ReadView):
            if data.page_seen > data.total or (data.progress < 15 and data.page_seen < min(2, data.total)):
                raise HTTPException(422)
            db.execute('''INSERT INTO chapter_views VALUES (?,?,?,?,1) ON CONFLICT(book,owner,chapter)
                DO UPDATE SET seen=excluded.seen,hits=hits+1 WHERE excluded.seen>=seen+86400''',
                (book, owner, data.chapter, int(time.time())))
        return _stats(db, owner, book)


def attach_counts(result):
    rows = result["data"]["items"]
    keys = {r["id"][4:] for r in rows if r.get("source") == "damconuong" and r.get("id", "").startswith("dcn-")}
    if not keys:
        return result
    args = tuple(keys)
    slots = ",".join("?" for _ in args)
    with _store() as db:
        ratings = {r[0]: (r[1], r[2]) for r in db.execute(
            f"SELECT book,avg(score),count(*) FROM ratings WHERE book IN ({slots}) GROUP BY book", args)}
        views = dict(db.execute(
            f"SELECT book,sum(hits) FROM chapter_views WHERE book IN ({slots}) GROUP BY book", args))
    def enrich(row):
        if row.get("source") != "damconuong":
            return row
        book = row["id"][4:]
        average, count = ratings.get(book, (0, 0))
        return dict(row, rating_average=average, rating_count=count, views=views.get(book, 0))
    return {**result, "data": {**result["data"], "items": [enrich(row) for row in rows]}}
