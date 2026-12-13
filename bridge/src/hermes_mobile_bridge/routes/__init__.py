"""The bridge's HTTP routes, one module per area (A4 split of app.py).

create_app (app.py) builds a `common.Ctx`, runs `core.build(ctx)` for the shared
helpers, then each area's `build(ctx)`, which returns that area's APIRouter.
"""
