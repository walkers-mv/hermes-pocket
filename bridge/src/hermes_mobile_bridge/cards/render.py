"""Server-side HTML for a validated card (the app's one generic card renderer is a WebView).

The page is built only from validated envelope fields, every value HTML-escaped, and
styled with the shared kit, so a new card kind is a bridge template, not an app
release. The only script is the kit's own hermes.js (charts) plus a fixed snippet
that reports the page height. Agent-written code never reaches a card.

Buttons are plain links to `hermes-action:<button id>`. The app intercepts that
navigation and runs the action from the envelope it already holds (closed set,
data only). There is no JS bridge.
"""

from __future__ import annotations

import html
import json
import re
from typing import Any

TONE_CLASS = {"neutral": "", "accent": "h-info", "ok": "h-ok", "warn": "h-warn", "danger": "h-danger"}
DELTA_CLASS = {"ok": "h-up", "danger": "h-down"}

# Card chrome on top of the kit. Transparent page: the app draws nothing behind it.
STYLE = """
html,body{background:transparent;margin:0}
body{padding-bottom:4px}
.hc{padding:12px 14px 14px;border:1px solid var(--h-border);border-radius:var(--h-radius);background:var(--h-surface)}
.hc.t-accent{border-left:4px solid var(--h-accent)}.hc.t-ok{border-left:4px solid var(--h-ok)}
.hc.t-warn{border-left:4px solid var(--h-warn-text)}.hc.t-danger{border-left:4px solid var(--h-danger)}
.hc-title{font-weight:700;font-size:1.05rem;margin:0 0 8px}
.hc-stack{display:flex;flex-direction:column}.hc-row{display:flex;flex-wrap:wrap;align-items:center}
.g-s{gap:6px}.g-m{gap:10px}.g-l{gap:16px}.hc-body>*+*{margin-top:10px}
.hc-caption{color:var(--h-text-dim);font-size:.85rem}.hc-p{margin:0}
.hc-row .h-stat{flex:1 1 90px;min-width:0}.h-stat .h-value{font-size:1.35rem}
.hc-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.hc-btn{display:inline-block;padding:9px 14px;min-height:40px;border-radius:999px;font-weight:600;
 font-size:.92rem;text-decoration:none;border:1px solid var(--h-border);color:var(--h-text);background:var(--h-bg)}
.hc-btn.primary{background:var(--h-accent);color:var(--h-accent-text);border-color:var(--h-accent)}
.hc-btn.danger{color:var(--h-danger)}
.hc-list{margin:0;padding-left:1.2em}.hc-chart{min-height:0}
.tt-ok{color:var(--h-ok)}.tt-warn{color:var(--h-warn-text)}.tt-danger{color:var(--h-danger)}.tt-accent{color:var(--h-accent)}
"""

# The height merge, a pure function so tests can run it on its own (tests/js).
# p = last reported height, c = last content height, b = body.scrollHeight,
# r = body rect height, d = documentElement.scrollHeight, v = innerHeight (the frame).
# Content is measured from <body>, which does not stretch to the frame, so the
# measure has no ceiling and no floor set by the WebView. documentElement.scrollHeight
# never drops below the frame, so it only counts when something overflows it. The
# result never shrinks unless the content did: that stops a grow/shrink loop when
# the frame catches up with an overflow. Returns [height, content].
MERGE_JS = (
    "function hcNext(p,c,b,r,d,v){var n=Math.ceil(Math.max(b,r));"
    "var h=d>v?Math.max(n,Math.ceil(d)):n;if(h<p&&n>=c)h=p;return[h,n];}"
)

# Reports the rendered height as document.title = "h:<px>". The app reads the title
# from navigation state (no injected JS, no onMessage). react-native-webview (14.x)
# has no title-change event: it sends navigation state only when a load starts or
# finishes. So once the page has loaded, each new height also makes a same-document
# fragment navigation (location.replace('#h:<px>'), no history entry). Android reports
# that through doUpdateVisitedHistory and iOS through decidePolicyForNavigationAction,
# both as a navigation-state event carrying the new title. Measures again on load, on
# fonts.ready, on image loads, on body resize (ResizeObserver) and on window resize.
# All of these share one requestAnimationFrame, so at most one change per frame. The
# 60/400 ms passes stay as a fallback for WebViews without ResizeObserver.
HEIGHT_JS = (
    "(function(){" + MERGE_JS +
    "var d=document,H=0,C=0,q=0,L=0;"
    "function r(){q=0;var b=d.body;if(!b)return;"
    "var n=hcNext(H,C,b.scrollHeight,b.getBoundingClientRect().height,d.documentElement.scrollHeight,innerHeight);"
    "C=n[1];if(n[0]===H)return;H=n[0];d.title='h:'+H;if(L)g();}"
    "function g(){try{location.replace('#h:'+H);}catch(x){}}"
    "function s(){if(q)return;q=1;(window.requestAnimationFrame||setTimeout)(r);}"
    "addEventListener('DOMContentLoaded',function(){r();"
    "if(window.ResizeObserver)new ResizeObserver(s).observe(d.body);"
    "for(var i=0;i<d.images.length;i++)d.images[i].addEventListener('load',s);"
    "if(d.fonts&&d.fonts.ready)d.fonts.ready.then(s);});"
    # One unconditional report just after load closes the gap between the load-time
    # read and L=1; from then on every change is reported as it happens.
    "addEventListener('load',function(){r();setTimeout(function(){L=1;r();g();},0);"
    "setTimeout(r,60);setTimeout(r,400);});"
    "addEventListener('resize',s);})();"
)


def e(v: Any) -> str:
    return html.escape("" if v is None else str(v), quote=True)


def _md(text: str) -> str:
    """The card `md` subset only: **bold**, *italic*, `code`. Escaped first."""
    t = e(text)
    t = re.sub(r"`([^`]+)`", r"<code>\1</code>", t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", t)
    t = re.sub(r"(?<![*\w])\*([^*]+)\*(?![*\w])", r"<em>\1</em>", t)
    return t


def _num(v: Any) -> str:
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return f"{v:,}" if isinstance(v, int) else str(v)


def node(n: dict) -> str:
    t = n["type"]
    if t in ("stack", "row"):
        cls = "hc-stack" if t == "stack" else "hc-row"
        gap = f" g-{n.get('gap', 'm')}"
        return f'<div class="{cls}{gap}">' + "".join(node(c) for c in n.get("children", [])) + "</div>"
    if t == "text":
        style = n.get("style", "body")
        # tt-* (text tone) is distinct from the card's own t-* (border) class.
        tone = f" tt-{n['tone']}" if n.get("tone") in ("ok", "warn", "danger", "accent") else ""
        body = _md(n["text"]) if n.get("md") else e(n["text"])
        if style == "title":
            return f'<div class="hc-title{tone}">{body}</div>'
        if style == "caption":
            return f'<div class="hc-caption{tone}">{body}</div>'
        if style == "mono":
            return f'<div class="{tone.strip()}"><code>{body}</code></div>'
        return f'<p class="hc-p{tone}">{body}</p>'
    if t == "stat":
        value = e(n.get("prefix", "")) + e(_num(n["value"])) + e(n.get("unit", ""))
        delta = ""
        if n.get("delta"):
            dcls = DELTA_CLASS.get(n.get("deltaTone", ""), "")
            delta = f'<div class="h-delta {dcls}">{e(n["delta"])}</div>'
        return (f'<div class="h-stat"><div class="h-label">{e(n["label"])}</div>'
                f'<div class="h-value">{value}</div>{delta}</div>')
    if t == "badge":
        return f'<span class="h-badge {TONE_CLASS.get(n.get("tone", "neutral"), "")}">{e(n["text"])}</span>'
    if t == "callout":
        tone = {"warn": "h-warn", "danger": "h-danger", "ok": "h-ok"}.get(n.get("tone", ""), "")
        return f'<div class="h-callout {tone}">{e(n["text"])}</div>'
    if t == "kv":
        return '<dl class="h-kv">' + "".join(
            f"<dt>{e(i['k'])}</dt><dd>{e(i['v'])}</dd>" for i in n["items"]) + "</dl>"
    if t == "list":
        tag = "ol" if n.get("ordered") else "ul"
        return f'<{tag} class="hc-list">' + "".join(f"<li>{e(i)}</li>" for i in n["items"]) + f"</{tag}>"
    if t == "progress":
        pct = round(n["value"] * 100, 1)
        tone = {"ok": " h-ok", "danger": " h-danger"}.get(n.get("tone", ""), "")
        label = f'<div class="hc-caption">{e(n["label"])}</div>' if n.get("label") else ""
        return f'{label}<div class="h-progress{tone}"><span style="width:{pct}%"></span></div>'
    if t == "chart":
        spec = json.dumps(n["spec"], ensure_ascii=False, separators=(",", ":"))
        return f'<div class="h-chart hc-chart" data-chart="{e(spec)}"></div>'
    if t == "table":
        align = n.get("align", [])
        def cell(tag: str, v: Any, i: int) -> str:
            a = align[i] if i < len(align) else "left"
            cls = ' class="h-r"' if a == "right" else ""
            return f"<{tag}{cls}>{e(v)}</{tag}>"
        head = "".join(cell("th", c, i) for i, c in enumerate(n["columns"]))
        rows = "".join("<tr>" + "".join(cell("td", c, i) for i, c in enumerate(r)) + "</tr>" for r in n["rows"])
        return (f'<div class="h-table-wrap"><table class="h-table"><thead><tr>{head}</tr></thead>'
                f"<tbody>{rows}</tbody></table></div>")
    if t == "divider":
        return "<hr>"
    if t == "image":
        src = n["src"]
        if isinstance(src, str):  # data: URI, validated
            aspect = n.get("aspect")
            style = f' style="aspect-ratio:{aspect};object-fit:cover;width:100%"' if aspect else ""
            return f'<img src="{e(src)}" alt="{e(n["alt"])}"{style}>'
        return f'<div class="hc-caption">{e(n["alt"])}</div>'  # artifact images: v1 shows alt text
    return ""


def page(card: dict) -> str:
    tone = card.get("tone", "neutral")
    title = f'<div class="hc-title">{e(card["title"])}</div>' if card.get("title") else ""
    body = "".join(node(n) for n in card["body"])
    buttons = "".join(
        f'<a class="hc-btn {e(b.get("style", "secondary"))}" href="hermes-action:{e(b["id"])}">{e(b["label"])}</a>'
        for b in card.get("actions", []))
    actions = f'<nav class="hc-actions">{buttons}</nav>' if buttons else ""
    return (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>h:0</title>"
        '<link rel="icon" href="data:,">'  # no /favicon.ico request per card
        '<link rel="stylesheet" href="/kit/v1/hermes.css">'
        f"<style>{STYLE}</style>"
        '<script src="/kit/v1/hermes.js" defer></script>'
        f"<script>{HEIGHT_JS}</script>"
        f'</head><body><article class="hc t-{e(tone)}">{title}<div class="hc-body">{body}</div>{actions}'
        "</article></body></html>"
    )


_H = {"stack": 0, "row": 0, "text": 24, "stat": 72, "badge": 26, "kv": 26, "list": 24, "progress": 30,
      "chart": 170, "table": 38, "callout": 52, "divider": 18, "image": 180}


def estimate_height(card: dict) -> int:
    """First-paint height before the page reports its real one (dp, rough)."""
    def h(n: dict) -> int:
        t = n["type"]
        if t == "stack":
            return sum(h(c) for c in n.get("children", [])) + 8 * max(0, len(n.get("children", [])) - 1)
        if t == "row":
            return max([h(c) for c in n.get("children", [])] or [0])
        if t == "kv":
            return 26 * len(n["items"])
        if t == "list":
            return 24 * len(n["items"])
        if t == "table":
            return 38 * (len(n["rows"]) + 1)
        if t == "chart" and n["spec"].get("type") == "spark":
            return 48
        if t in ("text", "callout"):
            return _H[t] * max(1, -(-len(n["text"]) // 42))
        return _H.get(t, 24)
    total = 26 + (30 if card.get("title") else 0) + (54 if card.get("actions") else 0)
    total += sum(h(n) + 10 for n in card["body"])
    return max(60, min(total, 1200))


def fallback_text(card: dict) -> str:
    """Plain text for offline, failed renders, and apps that can't render cards."""
    fb = (card.get("fallback") or {}).get("text")
    if fb:
        return fb
    parts = [card["title"]] if card.get("title") else []

    def walk(n: dict) -> None:
        t = n["type"]
        if t in ("text", "badge", "callout"):
            parts.append(n["text"])
        elif t == "stat":
            parts.append(f"{n['label']}: {n.get('prefix', '')}{_num(n['value'])}{n.get('unit', '')}")
        elif t == "kv":
            parts.extend(f"{i['k']}: {i['v']}" for i in n["items"])
        elif t == "list":
            parts.extend(n["items"])
        for c in n.get("children", []):
            walk(c)

    for n in card["body"]:
        walk(n)
    return "\n".join(parts)[:2048] or "Card"
