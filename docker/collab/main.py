"""Entry point: python main.py

COLLAB_PORT          listen port (default 8791)
COLLAB_HOST          listen address (default 0.0.0.0 in the container)
COLLAB_API_BASE      the PHP API (default http://web/gpt/backend/api/v1)
COLLAB_WEB           web's address for guest static files and API calls (default http://web)
COLLAB_ORIGINS       extra allowed browser origins, comma-separated
                     (same-host origins are always allowed)
GPT_EDITION          invites and the guest page exist only for "individual"
COLLAB_DATA          the invites database (default /data/collab.sqlite)
COLLAB_SECRET_FILE   JWT_SECRET alone, written by web (default /run/collab-secret/jwt)
COLLAB_TUNNEL_METRICS  cloudflared's metrics address (default http://tunnel:2000)
"""
import asyncio
import logging
import os

from collab.backend import PhpBackend
from collab.gateway import Gateway, Upstream
from collab.invites import Invites
from collab.server import CollabServer
from collab.tokens import SecretFile
from collab.tunnel import QuickTunnel


async def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    log = logging.getLogger("collab")
    origins = {o.strip() for o in os.environ.get("COLLAB_ORIGINS", "").split(",") if o.strip()}
    edition = os.environ.get("GPT_EDITION", "")
    invites = gateway = tunnel = None
    if edition == "individual":
        invites = Invites(os.environ.get("COLLAB_DATA", "/data/collab.sqlite"))
        gateway = Gateway(Upstream(os.environ.get("COLLAB_WEB", "http://web")), invites,
                          SecretFile(os.environ.get("COLLAB_SECRET_FILE", "/run/collab-secret/jwt")))
        tunnel = QuickTunnel(os.environ.get("COLLAB_TUNNEL_METRICS", "http://tunnel:2000"))
        log.info("individual edition: invites and the guest page are on")
    server = CollabServer(PhpBackend(os.environ.get("COLLAB_API_BASE", "http://web/gpt/backend/api/v1")), origins,
                          invites=invites, gateway=gateway, tunnel=tunnel, edition=edition)
    host, port = os.environ.get("COLLAB_HOST", "0.0.0.0"), int(os.environ.get("COLLAB_PORT", "8791"))
    srv = await asyncio.start_server(server.handle, host, port)
    log.info("listening on %s:%s", host, port)
    async with srv:
        await srv.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
