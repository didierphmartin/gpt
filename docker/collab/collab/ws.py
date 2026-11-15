"""Minimal WebSocket (RFC 6455) over asyncio streams. Standard library only.

Text frames, ping/pong and close; client frames must be masked; fragmented
messages are reassembled. Binary messages are refused (this protocol is JSON).
"""
import asyncio
import base64
import hashlib
import os
import struct

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MESSAGE = 256 * 1024

OP_CONT, OP_TEXT, OP_BIN, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


class Closed(Exception):
    def __init__(self, code=1000, reason=""):
        super().__init__(f"{code} {reason}")
        self.code, self.reason = code, reason


def accept_key(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def handshake_response(key: str) -> bytes:
    return (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept_key(key)}\r\n\r\n"
    ).encode()


def encode_frame(opcode: int, payload: bytes = b"", mask: bool = False) -> bytes:
    """Server frames are unmasked; mask=True is for the test client."""
    head = bytes([0x80 | opcode])
    n = len(payload)
    mbit = 0x80 if mask else 0
    if n < 126:
        head += bytes([mbit | n])
    elif n < 1 << 16:
        head += bytes([mbit | 126]) + struct.pack("!H", n)
    else:
        head += bytes([mbit | 127]) + struct.pack("!Q", n)
    if mask:
        key = os.urandom(4)
        payload = bytes(b ^ key[i % 4] for i, b in enumerate(payload))
        head += key
    return head + payload


async def read_frame(reader: asyncio.StreamReader, require_mask: bool = True):
    b1, b2 = await reader.readexactly(2)
    fin, opcode = b1 & 0x80, b1 & 0x0F
    masked, n = b2 & 0x80, b2 & 0x7F
    if n == 126:
        (n,) = struct.unpack("!H", await reader.readexactly(2))
    elif n == 127:
        (n,) = struct.unpack("!Q", await reader.readexactly(8))
    if n > MAX_MESSAGE:
        raise Closed(1009, "message too big")
    if require_mask and not masked:
        raise Closed(1002, "client frames must be masked")
    key = await reader.readexactly(4) if masked else None
    data = await reader.readexactly(n)
    if key:
        data = bytes(b ^ key[i % 4] for i, b in enumerate(data))
    return bool(fin), opcode, data


class Connection:
    """One open WebSocket. recv() returns the next text message."""

    def __init__(self, reader, writer, require_mask=True, mask_out=False):
        self.reader, self.writer = reader, writer
        self.require_mask, self.mask_out = require_mask, mask_out
        self._lock = asyncio.Lock()
        self.closed = False

    async def _write(self, opcode, payload=b""):
        if self.closed and opcode != OP_CLOSE:
            return
        async with self._lock:
            self.writer.write(encode_frame(opcode, payload, self.mask_out))
            await self.writer.drain()

    async def send(self, text: str):
        try:
            await self._write(OP_TEXT, text.encode())
        except (ConnectionError, RuntimeError):
            self.closed = True

    async def recv(self) -> str:
        parts, total = [], 0
        while True:
            fin, op, data = await read_frame(self.reader, self.require_mask)
            if op == OP_PING:
                await self._write(OP_PONG, data)
                continue
            if op == OP_PONG:
                continue
            if op == OP_CLOSE:
                code = struct.unpack("!H", data[:2])[0] if len(data) >= 2 else 1005
                raise Closed(code, "closed by peer")
            if op == OP_BIN:
                raise Closed(1003, "text frames only")
            if op not in (OP_TEXT, OP_CONT):
                raise Closed(1002, "bad opcode")
            total += len(data)
            if total > MAX_MESSAGE:
                raise Closed(1009, "message too big")
            parts.append(data)
            if fin:
                try:
                    return b"".join(parts).decode()
                except UnicodeDecodeError:
                    raise Closed(1007, "invalid utf-8")

    async def close(self, code=1000, reason=""):
        if self.closed:
            return
        try:
            await self._write(OP_CLOSE, struct.pack("!H", code) + reason.encode()[:120])
        except (ConnectionError, RuntimeError):
            pass
        self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass
