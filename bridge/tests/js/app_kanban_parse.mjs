// Runs app 1.11.5's OWN kanban parsers (app/src/lib/kanban.ts, the lanes/types/parsing
// sections, sliced out so no React/Expo import is needed) on bridge responses, for
// tests/test_kanban_shapes.py. Node >= 23 strips the TypeScript types itself.
// Usage: node app_kanban_parse.mjs <kanban.ts> <tmpdir>  (stdin: {"board":..,"lane":..,..})
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [src, tmp] = process.argv.slice(2);
const text = fs.readFileSync(src, "utf8");
const start = text.indexOf("// ------------------------------------------------------------------ lanes");
const end = text.indexOf("// ----------------------------------------------------------------- client");
if (start < 0 || end < 0) throw new Error("kanban.ts sections moved");
const out = path.join(tmp, "kanban_parsers.ts");
fs.writeFileSync(out, text.slice(start, end));
const m = await import(pathToFileURL(out).href);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const res = {
  board: m.parseBoardSummary(input.board),
  boards: m.parseBoards(input.boards),
  lanes: Object.fromEntries(Object.entries(input.lanes).map(([k, v]) => [k, m.parseLanePage(v, k)])),
  details: input.details.map((d) => m.parseDetail(d)),
  comments: input.comments.map((c) => m.parseComment(c)),
};
process.stdout.write(JSON.stringify(res));
