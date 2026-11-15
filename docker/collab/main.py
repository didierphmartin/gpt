"""Entry point: python main.py

COLLAB_PORT         listen port (default 8791)
COLLAB_HOST         listen address (default 0.0.0.0 in the container)
COLLAB_API_BASE     the PHP API (default http://web/gpt/backend/api/v1)
COLLAB_ORIGINS      extra allowed browser origins, comma-separated
                    (same-host origins are always allowed)
"""
import asyncio
import logging
import os

from collab.backend import PhpBackend
from collab.server import CollabServer


async def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    origins = {o.strip() for o in os.environ.get("COLLAB_ORIGINS", "").split(",") if o.strip()}
    server = CollabServer(PhpBackend(os.environ.get("COLLAB_API_BASE", "http://web/gpt/backend/api/v1")), origins)
    host, port = os.environ.get("COLLAB_HOST", "0.0.0.0"), int(os.environ.get("COLLAB_PORT", "8791"))
    srv = await asyncio.start_server(server.handle, host, port)
    logging.getLogger("collab").info("listening on %s:%s", host, port)
    async with srv:
        await srv.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
