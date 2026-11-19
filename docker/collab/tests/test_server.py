import asyncio
import base64
import json
import os
import unittest

from collab import ws
from collab.server import CollabServer, origin_allowed

ORIGIN = "http://app.test"


class FakeBackend:
    """token "u<id>" is user <id>; access is per (user, workflow)."""

    def __init__(self, access):
        self.access = access   # {user_id: {workflow ids}}

    async def user_id(self, token):
        return int(token[1:]) if token.startswith("u") and token[1:].isdigit() else None

    gone = set()   # deleted workflow ids: PHP answers 404

    async def can_open(self, token, workflow_id):
        return workflow_id in self.access.get(await self.user_id(token), set())

    async def workflow_status(self, token, workflow_id):
        if workflow_id in self.gone:
            return 404
        return 200 if await self.can_open(token, workflow_id) else 403


class Client:
    def __init__(self, conn):
        self.conn = conn

    async def send(self, msg):
        await self.conn.send(json.dumps(msg))

    async def recv(self, timeout=2):
        return json.loads(await asyncio.wait_for(self.conn.recv(), timeout))

    async def closed_with(self, timeout=2):
        try:
            await asyncio.wait_for(self.conn.recv(), timeout)
        except ws.Closed as e:
            return e.code
        return None


async def connect(port, path="/ws?workflow=5", origin=ORIGIN, host=None):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    key = base64.b64encode(os.urandom(16)).decode()
    host = host or "app.test"
    writer.write((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n").encode())
    await writer.drain()
    head = await reader.readuntil(b"\r\n\r\n")
    status = int(head.split(b" ")[1])
    if status != 101:
        writer.close()
        return status, None
    assert ws.accept_key(key).encode() in head
    return 101, Client(ws.Connection(reader, writer, require_mask=False, mask_out=True))


async def join(port, token, client, name="", wf=5):
    status, c = await connect(port, f"/ws?workflow={wf}")
    assert status == 101, status
    await c.send({"t": "hello", "token": token, "client": client, "name": name})
    return c


class ServerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.app = CollabServer(FakeBackend({1: {5}, 2: {5}, 3: {9}}))
        self.srv = await asyncio.start_server(self.app.handle, "127.0.0.1", 0)
        self.port = self.srv.sockets[0].getsockname()[1]

    async def asyncTearDown(self):
        self.srv.close()
        await self.srv.wait_closed()

    async def test_health(self):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        writer.write(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
        await writer.drain()
        self.assertIn(b"200 OK", await reader.read())

    async def test_other_paths_404(self):
        status, _ = await connect(self.port, "/frontend/assets/js/config.js")
        self.assertEqual(status, 404)

    async def test_foreign_origin_refused(self):
        status, _ = await connect(self.port, origin="http://evil.test")
        self.assertEqual(status, 403)

    async def test_workflow_required(self):
        status, _ = await connect(self.port, "/ws")
        self.assertEqual(status, 400)

    async def test_bad_token_closed_4401(self):
        c = await join(self.port, "nope", "client-aaaa")
        self.assertEqual(await c.closed_with(), 4401)

    async def test_no_access_closed_4403(self):
        c = await join(self.port, "u3", "client-aaaa")
        self.assertEqual(await c.closed_with(), 4403)

    async def test_two_peers_see_each_other(self):
        a = await join(self.port, "u1", "client-aaaa", "Alice")
        wa = await a.recv()
        self.assertEqual(wa["t"], "welcome")
        self.assertEqual(wa["peers"], [])
        self.assertEqual(wa["you"]["name"], "Alice")

        b = await join(self.port, "u2", "client-bbbb", "Bob")
        wb = await b.recv()
        self.assertEqual([p["name"] for p in wb["peers"]], ["Alice"])
        self.assertNotEqual(wb["you"]["color"], wa["you"]["color"])
        pj = await a.recv()
        self.assertEqual((pj["t"], pj["name"], pj["user_id"]), ("peer-join", "Bob", 2))

        await b.send({"t": "cursor", "x": 10.04, "y": -3})
        self.assertEqual(await a.recv(), {"t": "cursor", "by": "client-bbbb", "x": 10.0, "y": -3})

        await a.send({"t": "select", "nodes": [12, "13"]})
        self.assertEqual(await b.recv(), {"t": "select", "by": "client-aaaa", "nodes": ["12", "13"]})

        await b.conn.close()
        self.assertEqual(await a.recv(), {"t": "peer-leave", "client": "client-bbbb"})

    async def test_cursor_not_echoed_and_ping(self):
        a = await join(self.port, "u1", "client-aaaa")
        await a.recv()
        await a.send({"t": "cursor", "x": 1, "y": 2})
        await a.send({"t": "ping"})
        self.assertEqual(await a.recv(), {"t": "pong"})

    async def test_rooms_are_per_workflow(self):
        self.app.backend.access[1].add(9)
        a = await join(self.port, "u1", "client-aaaa", wf=5)
        await a.recv()
        c = await join(self.port, "u3", "client-cccc", wf=9)
        self.assertEqual((await c.recv())["peers"], [])
        await c.send({"t": "cursor", "x": 1, "y": 1})
        with self.assertRaises(asyncio.TimeoutError):
            await a.recv(timeout=0.3)

    async def test_same_tab_reconnect_keeps_color_and_no_leave(self):
        a = await join(self.port, "u1", "client-aaaa")
        color = (await a.recv())["you"]["color"]
        b = await join(self.port, "u2", "client-bbbb")
        await b.recv()
        await a.recv()  # peer-join b
        a2 = await join(self.port, "u1", "client-aaaa")
        self.assertEqual((await a2.recv())["you"]["color"], color)
        await a.conn.close()
        msg = await b.recv()
        self.assertEqual(msg["t"], "peer-join")   # the reconnect, not a leave
        with self.assertRaises(asyncio.TimeoutError):
            await b.recv(timeout=0.3)

    async def test_room_dropped_when_empty(self):
        a = await join(self.port, "u1", "client-aaaa")
        await a.recv()
        await a.conn.close()
        await asyncio.sleep(0.1)
        self.assertNotIn(5, self.app.rooms.rooms)


class EditsTest(unittest.IsolatedAsyncioTestCase):
    """Phase 2: ordered op batches and save coordination."""

    async def asyncSetUp(self):
        self.app = CollabServer(FakeBackend({1: {5}, 2: {5}, 3: {5}}), save_after=0.2)
        self.srv = await asyncio.start_server(self.app.handle, "127.0.0.1", 0)
        self.port = self.srv.sockets[0].getsockname()[1]

    async def asyncTearDown(self):
        self.srv.close()
        await self.srv.wait_closed()

    async def pair(self):
        a = await join(self.port, "u1", "client-aaaa", "A")
        await a.recv()
        b = await join(self.port, "u2", "client-bbbb", "B")
        await b.recv()
        await a.recv()   # peer-join b
        return a, b

    async def test_batches_are_numbered_and_sent_to_everyone(self):
        a, b = await self.pair()
        op = {"op": "node.move", "id": "u-1", "x": 1, "y": 2}
        await b.send({"t": "ops", "batch": "b1", "ops": [op]})
        for c in (a, b):   # the sender gets its own batch back, with its number
            self.assertEqual(await c.recv(), {"t": "ops", "seq": 1, "by": "client-bbbb", "batch": "b1", "ops": [op]})
        await a.send({"t": "ops", "batch": "a1", "ops": [op]})
        self.assertEqual((await b.recv())["seq"], 2)

    async def test_invalid_batch_refused(self):
        a, _ = await self.pair()
        await a.send({"t": "ops", "batch": "x", "ops": [{"op": "drop.table"}]})
        self.assertEqual(await a.recv(), {"t": "ops-refused", "batch": "x"})
        await a.send({"t": "ops", "batch": "y", "ops": []})
        self.assertEqual(await a.recv(), {"t": "ops-refused", "batch": "y"})

    async def test_leader_asked_to_save_after_quiet_period(self):
        a, b = await self.pair()
        await b.send({"t": "ops", "batch": "b1", "ops": [{"op": "node.remove", "id": "u-1"}]})
        await a.recv(); await b.recv()
        self.assertEqual(await a.recv(timeout=1), {"t": "save-request", "seq": 1})   # a joined first
        with self.assertRaises(asyncio.TimeoutError):
            await b.recv(timeout=0.3)
        await a.send({"t": "saved", "seq": 1})
        for c in (a, b):
            self.assertEqual(await c.recv(), {"t": "saved", "seq": 1, "by": "client-aaaa", "dirty": False})

    async def test_newcomer_to_dirty_room_triggers_save(self):
        a, b = await self.pair()
        await a.send({"t": "ops", "batch": "a1", "ops": [{"op": "meta.update", "name": "x"}]})
        await a.recv(); await b.recv()
        c = await join(self.port, "u3", "client-cccc", "C")
        welcome = await c.recv()
        self.assertEqual((welcome["seq"], welcome["saved_seq"], welcome["dirty"]), (1, 0, True))
        self.assertEqual((await a.recv())["t"], "peer-join")
        self.assertEqual(await a.recv(), {"t": "save-request", "seq": 1})

    async def test_leader_leaving_with_unsaved_edits_hands_over(self):
        a, b = await self.pair()
        await a.send({"t": "ops", "batch": "a1", "ops": [{"op": "edge.add", "from": "u-1"}]})
        await a.recv(); await b.recv()
        await a.conn.close()
        self.assertEqual((await b.recv())["t"], "peer-leave")
        self.assertEqual(await b.recv(), {"t": "save-request", "seq": 1})

    async def test_partial_save_keeps_room_dirty(self):
        a, b = await self.pair()
        for n in (1, 2):
            await a.send({"t": "ops", "batch": f"a{n}", "ops": [{"op": "node.move", "id": "u-1"}]})
            await a.recv(); await b.recv()
        await b.send({"t": "saved", "seq": 1})
        self.assertEqual(await a.recv(), {"t": "saved", "seq": 1, "by": "client-bbbb", "dirty": True})


class OriginTest(unittest.TestCase):
    def test_rules(self):
        self.assertTrue(origin_allowed("http://h:8080", "h:8080", set()))
        self.assertFalse(origin_allowed("http://h:8080", "other:8080", set()))
        self.assertTrue(origin_allowed("http://localhost", "localhost:8791", {"http://localhost"}))
        self.assertFalse(origin_allowed(None, "h", set()))


class FrameTest(unittest.TestCase):
    def test_lengths_roundtrip(self):
        async def run():
            for n in (0, 125, 126, 70000):
                r = asyncio.StreamReader()
                r.feed_data(ws.encode_frame(ws.OP_TEXT, b"x" * n, mask=True))
                fin, op, data = await ws.read_frame(r)
                self.assertEqual((fin, op, len(data)), (True, ws.OP_TEXT, n))
        asyncio.run(run())

    def test_unmasked_client_frame_refused(self):
        async def run():
            r = asyncio.StreamReader()
            r.feed_data(ws.encode_frame(ws.OP_TEXT, b"hi"))
            with self.assertRaises(ws.Closed):
                await ws.read_frame(r)
        asyncio.run(run())

    def test_too_big_refused(self):
        async def run():
            r = asyncio.StreamReader()
            r.feed_data(ws.encode_frame(ws.OP_TEXT, b"x" * (ws.MAX_MESSAGE + 1), mask=True))
            with self.assertRaises(ws.Closed) as cm:
                await ws.read_frame(r)
            self.assertEqual(cm.exception.code, 1009)
        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
