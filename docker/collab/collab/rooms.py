"""Rooms: one per workflow, holding who is there. Presence only (phase 1)."""
import json
from dataclasses import dataclass, field
from typing import Awaitable, Callable

PALETTE = ["#e11d48", "#2563eb", "#16a34a", "#d97706", "#7c3aed", "#0891b2", "#db2777", "#65a30d"]


@dataclass
class Peer:
    client: str
    user_id: int
    name: str
    send: Callable[[str], Awaitable[None]]
    color: str = ""
    select: list = field(default_factory=list)

    def public(self) -> dict:
        return {"client": self.client, "user_id": self.user_id, "name": self.name, "color": self.color,
                "select": self.select}


class Room:
    def __init__(self, workflow_id: int):
        self.workflow_id = workflow_id
        self.peers: dict[str, Peer] = {}

    def _free_color(self) -> str:
        used = {p.color for p in self.peers.values()}
        for c in PALETTE:
            if c not in used:
                return c
        return PALETTE[len(self.peers) % len(PALETTE)]

    async def join(self, peer: Peer) -> dict:
        old = self.peers.pop(peer.client, None)   # same tab reconnecting
        peer.color = old.color if old else self._free_color()
        others = [p.public() for p in self.peers.values()]
        self.peers[peer.client] = peer
        await self.broadcast({"t": "peer-join", **peer.public()}, exclude=peer.client)
        return {"t": "welcome", "you": peer.public(), "peers": others}

    async def leave(self, client: str):
        if self.peers.pop(client, None) is not None:
            await self.broadcast({"t": "peer-leave", "client": client})

    async def broadcast(self, msg: dict, exclude: str | None = None):
        text = json.dumps(msg, separators=(",", ":"))
        for p in list(self.peers.values()):
            if p.client != exclude:
                await p.send(text)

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
        elif t == "ping":
            return {"t": "pong"}
        return None


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and abs(v) < 1e7


class Rooms:
    def __init__(self):
        self.rooms: dict[int, Room] = {}

    def get(self, workflow_id: int) -> Room:
        if workflow_id not in self.rooms:
            self.rooms[workflow_id] = Room(workflow_id)
        return self.rooms[workflow_id]

    def drop_if_empty(self, workflow_id: int):
        room = self.rooms.get(workflow_id)
        if room is not None and not room.peers:
            del self.rooms[workflow_id]
