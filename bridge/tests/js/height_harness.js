// Runs the card height snippet (render.HEIGHT_JS) against a fake DOM, for
// tests/test_cards.py. It drives the snippet's events by hand: no real layout, so
// this proves the reporting logic, not WebView sizing.
// Usage: node height_harness.js merge '<json [[p,c,b,r,d,v],...]>'
//        node height_harness.js <snippet.js> '<json scenario>'
"use strict";
const fs = require("fs");

if (process.argv[2] === "merge") {
  // MERGE_JS on its own: a pure function.
  const hcNext = new Function(fs.readFileSync(0, "utf8") + "; return hcNext;")();
  const cases = JSON.parse(process.argv[3]);
  process.stdout.write(JSON.stringify(cases.map((a) => hcNext(...a))));
  process.exit(0);
}

const scenario = JSON.parse(process.argv[3]);
const listeners = {};
const timers = [];
let raf = [];
let ro = null;
const navs = [];
const titles = [];
const layout = { body: scenario.body, vh: scenario.vh, doc: null };
let title = "h:0";
let fontsResolve;

global.addEventListener = (n, f) => (listeners[n] = listeners[n] || []).push(f);
global.setTimeout = (f, ms) => timers.push({ f, ms: ms || 0 });
global.requestAnimationFrame = (f) => raf.push(f);
global.innerHeight = layout.vh;
global.location = { replace: (u) => navs.push(u) };
global.window = global;
if (scenario.resizeObserver !== false) {
  global.ResizeObserver = function (cb) { ro = cb; this.observe = () => {}; };
}
global.document = {
  get title() { return title; },
  set title(v) { title = v; titles.push(v); },
  images: [],
  fonts: { ready: new Promise((r) => (fontsResolve = r)) },
  body: {
    get scrollHeight() { return layout.body; },
    getBoundingClientRect: () => ({ height: layout.body - 0.4 }),
  },
  documentElement: { get scrollHeight() { return Math.max(layout.body, global.innerHeight); } },
};

const fire = (n) => (listeners[n] || []).forEach((f) => f());
const flushRaf = () => { const q = raf; raf = []; q.forEach((f) => f()); };
const runTimers = () => {
  timers.sort((a, b) => a.ms - b.ms);
  while (timers.length) timers.shift().f();
};

eval(fs.readFileSync(process.argv[2], "utf8"));

(async () => {
  const log = [];
  const mark = (step) => log.push({ step, title, navs: navs.slice() });
  fire("DOMContentLoaded"); mark("dcl");
  fire("load"); mark("load");
  runTimers(); mark("after_timers");
  fontsResolve(); await null; await null; flushRaf(); mark("fonts");
  for (const step of scenario.steps) {
    if (step.body !== undefined) layout.body = step.body;
    if (step.vh !== undefined) global.innerHeight = step.vh; // the app resized the frame
    if (step.ro && ro) { ro([]); ro([]); } // two callbacks in one frame
    if (step.resize) { fire("resize"); fire("resize"); }
    const pending = raf.length;
    flushRaf();
    log.push({ step: step.name, title, navs: navs.slice(), rafQueued: pending });
  }
  process.stdout.write(JSON.stringify({ log, titles, navs }));
})();
