"""Shared fixtures of the test_copilot_* files (the PHP tests' sqlite PDO and `php -S` stand-in servers).

- `copilot_db()`: an in-memory SqliteDb with users 7 (person) and 99 (the robot) and the user_api_keys table.
- `FakeServer`: a local HTTP server answering every request from a callable; each request (method, path,
  headers, decoded body) is recorded. Stands in for the copilot bridge and for a provider.
- `closed_port_url()`: a URL nothing listens on (a bridge that is down).
"""
from __future__ import annotations

import json
import re
import socket
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tests.unit.playbook.conftest import SqliteDb, sqlite_db

USER = 7
OTHER = 8
ROBOT = 99

USER_API_KEYS = ('CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,'
                 ' model TEXT NULL, base_url TEXT NULL, max_tokens INTEGER NULL, temperature REAL NULL,'
                 ' chat_endpoint TEXT NULL, streaming INTEGER NULL, supports_tools INTEGER NULL, system_prompt TEXT NULL,'
                 ' enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,'
                 ' updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, provider))')

OK = json.dumps({'id': 'x', 'object': 'chat.completion', 'choices': [
    {'index': 0, 'message': {'role': 'assistant', 'content': 'done'}, 'finish_reason': 'stop'}],
    'usage': {'prompt_tokens': 3, 'completion_tokens': 1}})
NOT_IN_PLAN = json.dumps({'error': {'message': 'model "claude-sonnet-4-5" is not in this Copilot plan',
                                    'type': 'invalid_request_error'}})


def copilot_db(*ddl: str):
    db = sqlite_db(USER_API_KEYS, 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)', *ddl)
    db.execute("INSERT INTO users (id, email, role, kind) VALUES (?, 'me@x', 'user', 'user'), (?, 'you@x', 'user', 'user'),"
               " (?, 'robot@synergyai.invalid', 'robot', 'service')", [USER, OTHER, ROBOT])
    return db


class MysqlishSqliteDb(SqliteDb):
    """SqliteDb that also takes the MySQL the controllers send (the PHP tests' MysqlishSqlitePdo):
    ON DUPLICATE KEY UPDATE on (user_id, provider), SHOW TABLES LIKE, SHOW COLUMNS FROM ... LIKE."""

    def _run(self, sql, params):
        m = re.match(r"\s*SHOW TABLES LIKE '([^']+)'", sql, re.I)
        if m:
            return self.conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [m.group(1)])
        m = re.match(r"\s*SHOW COLUMNS FROM `?(\w+)`? LIKE '([^']+)'", sql, re.I)
        if m:
            return self.conn.execute('SELECT name FROM pragma_table_info(?) WHERE name = ?', [m.group(1), m.group(2)])
        pos = sql.upper().find('ON DUPLICATE KEY UPDATE')
        if pos >= 0:
            tail = re.sub(r'VALUES\((\w+)\)', r'excluded.\1', sql[pos + len('ON DUPLICATE KEY UPDATE'):], flags=re.I)
            sql = sql[:pos] + 'ON CONFLICT(user_id, provider) DO UPDATE SET' + tail
        return super()._run(sql, params)


def mysqlish_db(*ddl: str) -> MysqlishSqliteDb:
    conn = sqlite3.connect(':memory:', check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.create_function('NOW', 0, lambda: time.strftime('%Y-%m-%d %H:%M:%S'))
    for statement in ddl:
        conn.execute(statement)
    conn.commit()
    return MysqlishSqliteDb(conn)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def closed_port_url() -> str:
    return f'http://127.0.0.1:{free_port()}'


class FakeServer:
    """answer(method, path, body) -> (status, text). Requests are in .requests as dicts
    {method, path, auth, x_api_key, body, raw}."""

    def __init__(self, answer):
        self.requests: list[dict] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def _handle(self):
                length = int(self.headers.get('Content-Length') or 0)
                raw = self.rfile.read(length).decode('utf-8') if length else ''
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = None
                path = self.path.split('?', 1)[0]
                server.requests.append({'method': self.command, 'path': path, 'raw': raw, 'body': body,
                                        'auth': self.headers.get('Authorization'),
                                        'x_api_key': self.headers.get('x-api-key')})
                status, text = answer(self.command, path, body)
                data = text.encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_DELETE = _handle

            def log_message(self, *args):
                pass

        self._httpd = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self._httpd.server_address[1]}'
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    @classmethod
    def fixed(cls, status: int, text: str) -> 'FakeServer':
        return cls(lambda method, path, body: (status, text))

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
