// Runs kit/hermes.js against a tiny fake DOM and exercises the SEAM helpers
// (Hermes.act, [data-act] binding, Hermes.state), printing one JSON report for
// tests/test_seam.py. Usage: node seam_harness.js <hermes.js> '<config json>'
//   config: {pathname, buttons: [{act, text}], responses: [{status, body}]}
"use strict";
const fs = require("fs");

const cfg = JSON.parse(process.argv[3]);

function makeNode(tag, attrs) {
  return {
    tagName: tag, attrs: Object.assign({}, attrs || {}), listeners: {}, disabled: false,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    click() { (this.listeners.click || []).forEach((fn) => fn({ preventDefault() {} })); },
  };
}

const buttons = (cfg.buttons || []).map((b) => {
  const a = { "data-act": b.act };
  if (b.text !== undefined) a["data-text"] = b.text;
  return makeNode("button", a);
});

global.document = {
  readyState: "complete",
  documentElement: { dataset: {} },
  createElementNS: (_ns, tag) => makeNode(tag),
  createElement: (tag) => makeNode(tag),
  querySelectorAll: (sel) => (sel === "[data-act]" ? buttons : []),
  addEventListener() {},
};
const location = { pathname: cfg.pathname || "/", href: "" };
global.window = { location };
const calls = [];
const responses = (cfg.responses || []).slice();
global.fetch = (url, init) => {
  calls.push({ url, method: init.method, body: init.body || null, headers: init.headers || null,
               credentials: init.credentials });
  const r = responses.shift() || { status: 200, body: {} };
  return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status,
                           json: () => Promise.resolve(r.body) });
};
global.console = { error() {}, log: console.log };
const log = console.log;
eval(fs.readFileSync(process.argv[2], "utf8"));
const H = window.Hermes;

function attempt(fn) {
  try { return { ok: fn() }; } catch (e) { return { error: e.message }; }
}
async function attemptAsync(fn) {
  try { return { ok: await fn() }; } catch (e) { return { error: e.message, code: e.code || null }; }
}

(async () => {
  const out = { actions: document.documentElement.dataset.actions, acts: {}, buttons: [], state: {} };
  for (const [name, verb, text] of cfg.acts || []) {
    location.href = "";
    const r = attempt(() => H.act(verb, text));
    out.acts[name] = Object.assign(r, { href: location.href });
  }
  for (const b of buttons) {
    location.href = "";
    b.click();
    out.buttons.push({ href: location.href, error: b.getAttribute("data-act-error"),
                       disabled: b.disabled, listeners: (b.listeners.click || []).length });
  }
  out.state.get = await attemptAsync(() => H.state.get());
  out.state.set = await attemptAsync(() => H.state.set("done", ["bags", "socks"]));
  out.state.del = await attemptAsync(() => H.state.set("note", null));
  out.state.badKey = await attemptAsync(() => H.state.set("no spaces", 1));
  out.calls = calls;
  log(JSON.stringify(out));
})();
