"""Invites (spec §6.1), in a SQLite file on the collab-data volume.

Kept here rather than in MySQL: only the collab service reads them, Python's
standard library has SQLite and no MySQL driver, and the hosted database never
gets the table. Only the SHA-256 of a token is stored; the token itself
(cgi_ + 32 random bytes, base64url) is shown once, in the link.
"""
import hashlib
import secrets
import sqlite3
import threading
import time

PREFIX = "cgi_"
TTL_CHOICES = {1: 3600, 24: 86400, 168: 7 * 86400}   # hours -> seconds


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def is_invite_token(token: str) -> bool:
    return isinstance(token, str) and token.startswith(PREFIX) and 20 < len(token) < 100


class Invites:
    def __init__(self, path: str):
        self._lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        with self._lock, self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS collab_invites (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_hash TEXT NOT NULL UNIQUE,
                workflow_id INTEGER NOT NULL,
                created_by INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                revoked_at INTEGER,
                last_used_at INTEGER)""")
            self.db.execute("CREATE TABLE IF NOT EXISTS collab_settings (k TEXT PRIMARY KEY, v TEXT)")

    def close(self):
        self.db.close()

    def create(self, workflow_id: int, created_by: int, ttl_hours: int, now: float | None = None) -> dict:
        ttl = TTL_CHOICES.get(int(ttl_hours), TTL_CHOICES[24])
        now = int(now if now is not None else time.time())
        token = PREFIX + secrets.token_urlsafe(32)
        with self._lock, self.db:
            cur = self.db.execute(
                "INSERT INTO collab_invites (token_hash, workflow_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?)",
                (token_hash(token), int(workflow_id), int(created_by), now, now + ttl))
        return {"id": cur.lastrowid, "token": token, "workflow_id": int(workflow_id), "expires_at": now + ttl}

    def lookup(self, token: str, now: float | None = None) -> dict | None:
        """The invite for this token, if it is live."""
        if not is_invite_token(token):
            return None
        now = int(now if now is not None else time.time())
        with self._lock:
            row = self.db.execute("SELECT * FROM collab_invites WHERE token_hash = ?", (token_hash(token),)).fetchone()
        if row is None or row["revoked_at"] is not None or row["expires_at"] <= now:
            return None
        return dict(row)

    def touch(self, invite_id: int):
        with self._lock, self.db:
            self.db.execute("UPDATE collab_invites SET last_used_at = ? WHERE id = ?", (int(time.time()), invite_id))

    def active(self, workflow_id: int, created_by: int, now: float | None = None) -> list[dict]:
        now = int(now if now is not None else time.time())
        with self._lock:
            rows = self.db.execute(
                "SELECT id, workflow_id, created_at, expires_at, last_used_at FROM collab_invites "
                "WHERE workflow_id = ? AND created_by = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id",
                (int(workflow_id), int(created_by), now)).fetchall()
        return [dict(r) for r in rows]

    def revoke(self, invite_id: int, created_by: int) -> bool:
        with self._lock, self.db:
            cur = self.db.execute(
                "UPDATE collab_invites SET revoked_at = ? WHERE id = ? AND created_by = ? AND revoked_at IS NULL",
                (int(time.time()), int(invite_id), int(created_by)))
        return cur.rowcount == 1

    def get_setting(self, key: str) -> str | None:
        with self._lock:
            row = self.db.execute("SELECT v FROM collab_settings WHERE k = ?", (key,)).fetchone()
        return row["v"] if row else None

    def set_setting(self, key: str, value: str | None):
        with self._lock, self.db:
            if value is None:
                self.db.execute("DELETE FROM collab_settings WHERE k = ?", (key,))
            else:
                self.db.execute("INSERT OR REPLACE INTO collab_settings (k, v) VALUES (?, ?)", (key, value))
