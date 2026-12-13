/* Hermes Mobile artifact kit v1: /kit/v1/hermes.js (optional, no dependencies).
 *
 * Charts: put the data in a data-chart attribute and include this script.
 *   <div class="h-chart" data-chart='{"type":"bar","labels":["Mon","Tue"],
 *        "series":[{"name":"Steps","values":[4200,6100]}]}'></div>
 *   type: "bar" | "line" | "spark". Several series → grouped bars / several lines
 *   plus a legend. Optional: "prefix" (before numbers, e.g. "£" or "$"), "unit"
 *   (after numbers, e.g. "%" or " kg"), "max" (fixed y max),
 *   "target" (a number: dashed reference line, e.g. a daily goal) with
 *   "targetLabel" (legend text, default "Target"). Use "target" for a goal or
 *   threshold instead of adding a second series of identical values.
 * Tables: <th data-sort> on a .h-table header makes that column sortable.
 * Tabs:   <div class="h-tabs"><button data-tab="a">A</button>…</div>
 *         <section data-tab-panel="a">…</section>
 *
 * Actions (artifacts answer back; docs/design/artifact-actions-and-state.md §1):
 *   <button class="h-btn" data-act="reply" data-text="Bags are packed">Tell Hermes</button>
 *   data-act: "reply" (sent as the user's message after they confirm), "prefill" (put in
 *   the composer) or "copy". Or from code: Hermes.act("reply", "Bags are packed").
 *   Text is at most 512 UTF-8 bytes; longer throws instead of being cut. A page can
 *   check document.documentElement.dataset.actions ("reply prefill copy").
 * Saved state (only in artifacts, under /a/; elsewhere it throws):
 *   var s = await Hermes.state.get();            // {} first time
 *   await Hermes.state.set("done", ["bags"]);    // null deletes the key
 *   Keys match [A-Za-z0-9_.-]{1,64}; 4 KB per value, 32 keys, 16 KB per artifact.
 *
 * Everything is built with DOM APIs (no innerHTML from data). Calling
 * Hermes.render(root) re-renders charts after you change data-chart.
 */
(function () {
  "use strict";
  var NS = "http://www.w3.org/2000/svg";
  var COLORS = ["--h-c1", "--h-c2", "--h-c3", "--h-c4", "--h-c5", "--h-c6"];

  function el(name, attrs, parent) {
    var n = document.createElementNS(NS, name);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function color(i) { return "var(" + COLORS[i % COLORS.length] + ")"; }
  // Exact value, for tooltips and legends.
  // Sign, then prefix, then number, then unit: -£5, £1.2k, 40%.
  function affix(v, body, spec) { return (v < 0 ? "-" : "") + (spec.prefix || "") + body + (spec.unit || ""); }
  function fmt(v, spec) { return affix(v, (Math.round(Math.abs(v) * 100) / 100).toLocaleString(), spec); }
  // Axis ticks share one scale, picked from the axis max, so a chart never
  // mixes "12k" with "6,000".
  function fmtAxis(v, max, spec) {
    var m = Math.abs(max), a = Math.abs(v), s;
    if (a < 1e-9) return affix(0, "0", spec);
    if (m >= 1e6) s = trim(a / 1e6) + "M";
    else if (m >= 1e4) s = trim(a / 1e3) + "k";
    else s = (Math.round(a * 100) / 100).toLocaleString();
    return affix(v, s, spec);
  }
  function trim(x) { return String(Math.round(x * 10) / 10); }
  // Smallest "round" number >= m. Fine steps keep headroom under ~25%
  // (11,000 -> 12,000, not 20,000); halves of each step are clean tick labels.
  var NICE = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  function niceMax(m) {
    if (m <= 0) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(m))), f = m / p;
    for (var i = 0; i < NICE.length; i++) if (f <= NICE[i] + 1e-9) return NICE[i] * p;
    return 10 * p;
  }

  function chart(node) {
    var spec;
    try { spec = JSON.parse(node.getAttribute("data-chart")); } catch (e) { return; }
    var series = (spec.series || []).filter(function (s) { return s && s.values; });
    if (!series.length) return;
    var labels = spec.labels || series[0].values.map(function (_, i) { return String(i + 1); });
    var type = spec.type || "bar", spark = type === "spark";
    while (node.firstChild) node.removeChild(node.firstChild);

    var W = 320, H = spark ? 40 : 180, padL = spark ? 0 : 36, padB = spark ? 0 : 22, padT = spark ? 2 : 8;
    var target = (typeof spec.target === "number" && isFinite(spec.target)) ? spec.target : null;
    var all = [].concat.apply([], series.map(function (s) { return s.values; })).filter(isFinite);
    if (target !== null) all.push(target);
    var max = spec.max || niceMax(Math.max.apply(null, all.concat([0])));
    var min = Math.min(0, Math.min.apply(null, all));
    var plotW = W - padL, plotH = H - padB - padT;
    function y(v) { return padT + plotH - ((v - min) / (max - min || 1)) * plotH; }

    var svg = el("svg", { viewBox: "0 0 " + W + " " + H, role: "img",
      "aria-label": spec.title || (series[0].name || "chart") });
    if (spark) node.classList.add("h-spark");

    if (!spark) {
      [0, 0.5, 1].forEach(function (t) {
        var v = min + (max - min) * t, yy = y(v);
        el("line", { x1: padL, x2: W, y1: yy, y2: yy, "class": "h-axis" }, svg);
        var tx = el("text", { x: padL - 6, y: yy + 4, "text-anchor": "end" }, svg);
        tx.textContent = fmtAxis(v, max, spec);
      });
      // Show every label that fits (~30 viewBox units each), thin out the rest.
      var step = Math.max(1, Math.ceil(labels.length * 30 / plotW));
      labels.forEach(function (l, i) {
        if (i % step) return;
        var cx = padL + (i + 0.5) * (plotW / labels.length);
        var tx = el("text", { x: cx, y: H - 6, "text-anchor": "middle" }, svg);
        tx.textContent = String(l).slice(0, 10);
      });
    }

    var n = labels.length, band = plotW / n;
    if (type === "bar") {
      var inner = band * 0.72, bw = inner / series.length;
      series.forEach(function (s, si) {
        s.values.forEach(function (v, i) {
          if (!isFinite(v)) return;
          var x = padL + i * band + (band - inner) / 2 + si * bw;
          var top = y(Math.max(v, 0)), bottom = y(Math.min(v, 0));
          var r = el("rect", { x: x, y: top, width: Math.max(bw - 2, 1), height: Math.max(bottom - top, 1),
            rx: 3, fill: color(si) }, svg);
          var t = el("title", {}, r); t.textContent = (s.name ? s.name + " · " : "") + labels[i] + ": " + fmt(v, spec);
        });
      });
    } else {
      series.forEach(function (s, si) {
        var pts = s.values.map(function (v, i) {
          return isFinite(v) ? (padL + (i + 0.5) * band) + "," + y(v) : null;
        }).filter(Boolean);
        el("polyline", { points: pts.join(" "), fill: "none", stroke: color(si),
          "stroke-width": spark ? 2 : 2.5, "stroke-linejoin": "round", "stroke-linecap": "round" }, svg);
        if (!spark && pts.length <= 31) pts.forEach(function (p) {
          var xy = p.split(","); el("circle", { cx: xy[0], cy: xy[1], r: 3, fill: color(si) }, svg);
        });
      });
    }
    if (target !== null) {
      var ty = y(target);
      var tl = el("line", { x1: padL, x2: W, y1: ty, y2: ty, "class": "h-target" }, svg);
      var tt = el("title", {}, tl); tt.textContent = (spec.targetLabel || "Target") + ": " + fmt(target, spec);
    }
    node.appendChild(svg);

    if (!spark && (series.length > 1 || target !== null)) {
      var ul = document.createElement("ul");
      ul.className = "h-legend";
      series.forEach(function (s, si) {
        var li = document.createElement("li");
        li.style.setProperty("--h-swatch", color(si));
        li.textContent = s.name || "Series " + (si + 1);
        ul.appendChild(li);
      });
      if (target !== null) {
        var tli = document.createElement("li");
        tli.className = "h-legend-target";
        tli.textContent = (spec.targetLabel || "Target") + " " + fmt(target, spec);
        ul.appendChild(tli);
      }
      node.appendChild(ul);
    }
  }

  function sortable(table) {
    var ths = table.querySelectorAll("th[data-sort]");
    ths.forEach(function (th) {
      th.addEventListener("click", function () {
        var idx = Array.prototype.indexOf.call(th.parentNode.children, th);
        var dir = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
        ths.forEach(function (o) { o.removeAttribute("aria-sort"); });
        th.setAttribute("aria-sort", dir);
        var body = table.tBodies[0];
        var rows = Array.prototype.slice.call(body.rows);
        rows.sort(function (a, b) {
          var x = a.cells[idx].getAttribute("data-value") || a.cells[idx].textContent.trim();
          var z = b.cells[idx].getAttribute("data-value") || b.cells[idx].textContent.trim();
          var nx = parseFloat(x.replace(/[^0-9.\-]/g, "")), nz = parseFloat(z.replace(/[^0-9.\-]/g, ""));
          var c = (isFinite(nx) && isFinite(nz)) ? nx - nz : x.localeCompare(z);
          return dir === "ascending" ? c : -c;
        });
        rows.forEach(function (r) { body.appendChild(r); });
      });
    });
  }

  function tabs(bar) {
    var buttons = bar.querySelectorAll("button[data-tab]");
    function show(name) {
      buttons.forEach(function (b) { b.setAttribute("aria-selected", String(b.getAttribute("data-tab") === name)); });
      document.querySelectorAll("[data-tab-panel]").forEach(function (p) {
        p.hidden = p.getAttribute("data-tab-panel") !== name;
      });
    }
    bar.setAttribute("role", "tablist");
    buttons.forEach(function (b) {
      b.setAttribute("role", "tab");
      b.addEventListener("click", function () { show(b.getAttribute("data-tab")); });
    });
    if (buttons.length) show(buttons[0].getAttribute("data-tab"));
  }

  // ------------------------------------------------------------ actions
  var VERBS = ["reply", "prefill", "copy"];
  var ACT_MAX_BYTES = 512;

  function utf8(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text);
    var bin = unescape(encodeURIComponent(text)), out = [];
    for (var i = 0; i < bin.length; i++) out.push(bin.charCodeAt(i));
    return out;
  }
  function b64url(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  // The link the app intercepts: hermes-action:<verb>#<base64url of UTF-8 text>.
  function actionUrl(verb, text) {
    if (VERBS.indexOf(verb) < 0) throw new Error("Hermes.act: unknown action \"" + verb + "\" (use " + VERBS.join(", ") + ")");
    if (typeof text !== "string" || !text) throw new Error("Hermes.act: text must be a non-empty string");
    var bytes = utf8(text);
    if (bytes.length > ACT_MAX_BYTES) {
      throw new Error("Hermes.act: text is " + bytes.length + " bytes; the limit is " + ACT_MAX_BYTES + " (put the rest in the page)");
    }
    return "hermes-action:" + verb + "#" + b64url(bytes);
  }
  function act(verb, text) {
    var url = actionUrl(verb, text);
    window.location.href = url;
    return url;
  }
  function bindAct(node) {
    var verb = node.getAttribute("data-act"), text = node.getAttribute("data-text");
    try { actionUrl(verb, text); } catch (e) {
      // Visible, not silent: the button is disabled and says why in the console.
      node.setAttribute("data-act-error", e.message);
      node.setAttribute("aria-disabled", "true");
      if ("disabled" in node) node.disabled = true;
      if (typeof console !== "undefined") console.error(e.message);
      return;
    }
    node.addEventListener("click", function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      act(node.getAttribute("data-act"), node.getAttribute("data-text"));
    });
  }

  // ------------------------------------------------------------ saved state
  var STATE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
  function stateUrl() {
    var m = /^\/a\/([^\/]+)/.exec((window.location && window.location.pathname) || "");
    if (!m) throw new Error("Hermes.state only works in an artifact opened from the app (an /a/ page)");
    return "/a/" + m[1] + "/state";
  }
  function stateCall(url, init) {
    return fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) {
          var err = (body && body.error) || {};
          var e = new Error("Hermes.state: " + (err.message || ("HTTP " + r.status)));
          e.code = err.code || ("http_" + r.status);
          e.status = r.status;
          throw e;
        }
        return body;
      });
    });
  }
  var state = {
    get: function () {
      var url = stateUrl();
      return stateCall(url, { method: "GET", credentials: "same-origin", cache: "no-store" })
        .then(function (body) { return body.values || {}; });
    },
    set: function (key, value) {
      var url = stateUrl();
      if (typeof key !== "string" || !STATE_KEY.test(key)) {
        throw new Error("Hermes.state.set: key must match [A-Za-z0-9_.-]{1,64}");
      }
      if (value === undefined) throw new Error("Hermes.state.set: value is undefined (use null to delete)");
      return stateCall(url, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: key, value: value }),
      }).then(function () { return true; });
    },
  };

  function render(root) {
    root = root || document;
    root.querySelectorAll(".h-chart[data-chart]").forEach(chart);
    root.querySelectorAll("table.h-table").forEach(function (t) { if (!t.__hSort) { t.__hSort = 1; sortable(t); } });
    root.querySelectorAll(".h-tabs").forEach(function (b) { if (!b.__hTabs) { b.__hTabs = 1; tabs(b); } });
    root.querySelectorAll("[data-act]").forEach(function (n) { if (!n.__hAct) { n.__hAct = 1; bindAct(n); } });
  }

  if (document.documentElement && document.documentElement.dataset) {
    document.documentElement.dataset.actions = VERBS.join(" ");
  }
  window.Hermes = { render: render, chart: chart, act: act, actionUrl: actionUrl, state: state };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { render(); });
  else render();
})();
