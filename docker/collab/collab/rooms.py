"""Rooms: one per workflow. Presence (phase 1) and ordered shared edits (phase 2).

Edits arrive as batches of ops ({"t":"ops","ops":[…]}). The room numbers each
batch (seq) and sends it to everyone, the sender included, so every editor
applies the same batches in the same order. The room does not keep the
document: the editors do. It keeps the batches since the last save, so it
knows whether the database is behind, and asks one editor (the leader, the
earliest still in the room) to save 3 s after the last edit, when someone
joins a room with unsaved edits, and when the leader leaves with some.
"""
import asyncio
import json
from dataclasses import dataclass, field
from typing import Awaitable, Callable

from .filters import guest_ops, mask_ops

PALETTE = ["#e11d48", "#2563eb", "#16a34a", "#d97706", "#7c3aed", "#0891b2", "#db2777", "#65a30d"]
OP_TYPES = {"node.add", "node.remove", "node.move", "node.update", "node.ports", "edge.add", "edge.remove",
            "meta.update"}
MAX_OPS = 500
SAVE_AFTER = 3.0


@dataclass
class Peer:
    client: str
    user_id: int
    name: str
    send: Callable[[str], Awaitable[None]]
    color: str = ""
    select: list = field(default_factory=list)
    role: str = "member"          # "guest": joined by invite (spec §6); never saves, sees masked data
    invite_id: int | None = None
    close: Callable[[int, str], Awaitable[None]] | None = None

    def public(self) -> dict:
        return {"client": self.client, "user_id": self.user_id, "name": self.name, "color": self.color,
                "select": self.select, "role": self.role}


class Room:
    def __init__(self, workflow_id: int, save_after: float = SAVE_AFTER):
        self.workflow_id = workflow_id
        self.peers: dict[str, Peer] = {}
        self.seq = 0              # last batch number
        self.saved_seq = 0        # every batch <= this is in the database
        self.unsaved: list[int] = []
        self.save_after = save_after
        self._save_timer: asyncio.TimerHandle | None = None

    # --- presence -------------------------------------------------------

    def _free_color(self) -> str:
        used = {p.color for p in self.peers.values()}
        for c in PALETTE:
            if c not in used:
                return c
        return PALETTE[len(self.peers) % len(PALETTE)]

    @property
    def leader(self) -> Peer | None:
        """The earliest member still in the room. A guest never saves: it would
        save through the host's account a document it only sees masked."""
        return next((p for p in self.peers.values() if p.role != "guest"), None)

    @property
    def has_member(self) -> bool:
        return self.leader is not None

    async def join(self, peer: Peer) -> dict:
        old = self.peers.pop(peer.client, None)   # same tab reconnecting
        peer.color = old.color if old else self._free_color()
        others = [p.public() for p in self.peers.values()]
        self.peers[peer.client] = peer
        await self.broadcast({"t": "peer-join", **peer.public()}, exclude=peer.client)
        if self.unsaved and self.leader is not None and self.leader.client != peer.client:
            # The newcomer loaded the database; it is behind. The leader saves,
            # and the newcomer reloads on the "saved" that follows.
            await self.request_save()
        return {"t": "welcome", "you": peer.public(), "peers": others, "seq": self.seq,
                "saved_seq": self.saved_seq, "dirty": bool(self.unsaved),
                "host": self.has_member}

    async def leave(self, client: str):
        was_leader = self.leader is not None and self.leader.client == client
        if self.peers.pop(client, None) is not None:
            await self.broadcast({"t": "peer-leave", "client": client})
        if was_leader and self.unsaved and self.leader is not None:
            await self.request_save()
        if self.peers and self.leader is None:
            # Only guests are left, and nobody can save for them: what was not
            # saved is lost. They reload what the database has and wait.
            self.unsaved = []
            self.saved_seq = self.seq
            self._cancel_timer()
            await self.broadcast({"t": "host-away", "seq": self.seq})
        if not self.peers:
            self._cancel_timer()

    async def broadcast(self, msg: dict, exclude: str | None = None):
        text = json.dumps(msg, separators=(",", ":"))
        guest_text = None
        for p in list(self.peers.values()):
            if p.client == exclude:
                continue
            if p.role == "guest" and msg.get("t") == "ops":
                if guest_text is None:
                    guest_text = json.dumps({**msg, "ops": mask_ops(msg["ops"])}, separators=(",", ":"))
                await p.send(guest_text)
            else:
                await p.send(text)

    async def close_invite(self, invite_id: int, code: int = 4403, reason: str = "invite revoked"):
        for p in [p for p in self.peers.values() if p.invite_id == invite_id]:
            if p.close is not None:
                await p.close(code, reason)

    # --- saving ---------------------------------------------------------

    def _cancel_timer(self):
        if self._save_timer is not None:
            self._save_timer.cancel()
            self._save_timer = None

    def _schedule_save(self):
        self._cancel_timer()
        loop = asyncio.get_running_loop()
        self._save_timer = loop.call_later(self.save_after, lambda: asyncio.ensure_future(self.request_save()))

    async def request_save(self):
        self._cancel_timer()
        leader = self.leader
        if leader is not None and self.unsaved:
            await leader.send(json.dumps({"t": "save-request", "seq": self.seq}))

    # --- frames ---------------------------------------------------------

    async def handle(self, client: str, msg: dict) -> dict | None:
        """A frame from a peer. Returns a reply for the sender, if any."""
        peer = self.peers.get(client)
        if peer is None:
            return None
        t = msg.get("t")
        if t == "cursor":
            x, y = msg.get("x"), msg.get("y")
            if _num(x) and _num(y):
                await self.broadcast({"t": "cursor", "by": client, "x": round(x, 1), "y": round(y, 1)}, exclude=client)
            elif x is None:   # left the canvas
                await self.broadcast({"t": "cursor", "by": client, "x": None, "y": None}, exclude=client)
        elif t == "select":
            nodes = msg.get("nodes")
            if isinstance(nodes, list):
                peer.select = [str(n)[:64] for n in nodes[:500]]
                await self.broadcast({"t": "select", "by": client, "nodes": peer.select}, exclude=client)
        elif t == "ops":
            ops = msg.get("ops")
            if not _valid_ops(ops):
                return {"t": "ops-refused", "batch": msg.get("batch")}
            if peer.role == "guest" and not self.has_member:
                # Nobody here could save it: the guest waits for the host.
                return {"t": "ops-refused", "batch": msg.get("batch"), "reason": "host-away"}
            if peer.role == "guest":
                ops = guest_ops(ops)
                if not ops:
                    return {"t": "ops-refused", "batch": msg.get("batch"), "reason": "not-allowed"}
            self.seq += 1
            self.unsaved.append(self.seq)
            await self.broadcast({"t": "ops", "seq": self.seq, "by": client, "batch": msg.get("batch"), "ops": ops})
            self._schedule_save()
        elif t == "saved":
            seq = msg.get("seq")
            if isinstance(seq, int) and 0 <= seq <= self.seq:
                self.saved_seq = max(self.saved_seq, seq)
                self.unsaved = [s for s in self.unsaved if s > self.saved_seq]
                if not self.unsaved:
                    self._cancel_timer()
                await self.broadcast({"t": "saved", "seq": seq, "by": client, "dirty": bool(self.unsaved)})
        elif t == "save-failed":
            await self.broadcast({"t": "save-failed", "by": client, "error": str(msg.get("error") or "")[:300]})
        elif t == "ping":
            return {"t": "pong"}
        return None


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and abs(v) < 1e7


def _valid_ops(ops) -> bool:
    if not isinstance(ops, list) or not 0 < len(ops) <= MAX_OPS:
        return False
    return all(isinstance(o, dict) and o.get("op") in OP_TYPES for o in ops)


class Rooms:
    def __init__(self, save_after: float = SAVE_AFTER):
        self.rooms: dict[int, Room] = {}
        self.save_after = save_after

    def get(self, workflow_id: int) -> Room:
        if workflow_id not in self.rooms:
            self.rooms[workflow_id] = Room(workflow_id, self.save_after)
        return self.rooms[workflow_id]

    async def close_invite(self, invite_id: int, code: int = 4403, reason: str = "invite revoked"):
        for room in list(self.rooms.values()):
            await room.close_invite(invite_id, code, reason)

    def drop_if_empty(self, workflow_id: int):
        room = self.rooms.get(workflow_id)
        if room is not None and not room.peers:
            room._cancel_timer()
            del self.rooms[workflow_id]
