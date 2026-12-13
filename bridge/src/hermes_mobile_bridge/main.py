"""ASGI entrypoint used by `hermes-mobile serve` (which also mounts the internal listener).

Run the bridge with `hermes-mobile serve`, not with a bare `uvicorn` command: serve
enforces the Tailscale bind guard and keeps uvicorn's access log off. If you do point
uvicorn at `hermes_mobile_bridge.main:app` anyway, its access log is disabled here
(F8: it would log the bearer tokens in /a/, /u/ and /c/ URLs), and /internal/* is not
served (F1: that is app.state.internal_app, on the loopback listener only).
"""

import logging

from .app import create_app

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logging.getLogger("uvicorn.access").disabled = True

app = create_app()
