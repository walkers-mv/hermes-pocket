// Runs kit/hermes.js against a tiny fake DOM and prints what one chart rendered,
// as JSON, for tests/test_kit.py. Usage: node chart_harness.js <hermes.js> '<spec json>'
"use strict";
const fs = require("fs");

function makeNode(tag) {
  return {
    tagName: tag, attrs: {}, children: [], textContent: "", className: "",
    style: { setProperty() {} },
    classList: { add() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children.splice(this.children.indexOf(c), 1); },
    get firstChild() { return this.children[0] || null; },
  };
}

const chartNode = makeNode("div");
chartNode.setAttribute("data-chart", process.argv[3]);

global.document = {
  readyState: "complete",
  createElementNS: (_ns, tag) => makeNode(tag),
  createElement: (tag) => makeNode(tag),
  querySelectorAll: () => [],
  addEventListener() {},
};
global.window = {};
eval(fs.readFileSync(process.argv[2], "utf8"));
window.Hermes.chart(chartNode);

const all = [];
(function walk(n) { all.push(n); n.children.forEach(walk); })(chartNode);
const svg = all.find((n) => n.tagName === "svg");
const texts = (anchor) => svg.children
  .filter((n) => n.tagName === "text" && n.attrs["text-anchor"] === anchor).map((n) => n.textContent);
console.log(JSON.stringify({
  bars: all.filter((n) => n.tagName === "rect").length,
  targetLines: all.filter((n) => n.attrs.class === "h-target").length,
  xLabels: texts("middle"),
  yLabels: texts("end"),
  legend: all.filter((n) => n.tagName === "li").map((n) => n.textContent),
  tooltips: all.filter((n) => n.tagName === "title").map((n) => n.textContent),
}));
