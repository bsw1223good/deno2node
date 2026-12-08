import { count, statsAllowed, setStatsAllowed, onStatsChange } from "./count.js";
import { convert } from "./core.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LABEL = { danger: "Critical", warn: "Review", info: "Info" };

const EX_DJ = `{
  "name": "@me/api",
  "version": "1.0.0",
  "imports": {
    "@std/path": "jsr:@std/path@^1.0.8",
    "hono": "jsr:@hono/hono@^4.6.0",
    "zod": "npm:zod@^3.23.8"
  },
  "tasks": {
    "dev": "deno run --allow-net --allow-read --watch main.ts",
    "test": "deno test -A"
  }
}`;
const EX_SRC = `import { join } from "@std/path";
import { Hono } from "hono";
import { z } from "zod";
import chalk from "https://esm.sh/chalk@5.3.0";

const port = Number(Deno.env.get("PORT") ?? 8000);
const dataDir = join(Deno.cwd(), "data");
const config = JSON.parse(await Deno.readTextFile(join(dataDir, "config.json")));
const kv = await Deno.openKv();

const app = new Hono();
app.get("/", (c) => c.text("ok"));
Deno.serve({ port }, app.fetch);

if (import.meta.main) console.log(chalk.green("listening on " + port), Deno.args);`;

let hasResult = false;
const setCopy = (on) => document.querySelectorAll("[data-copy]").forEach((b) => (b.disabled = !on));

function showStatus(html) { $("status").innerHTML = html; }

function run() {
  let r;
  try { r = convert({ denoJson: $("dj").value, code: $("src").value }); }
  catch (e) { r = { ok: false, error: "Unexpected error while checking — please report it with your input (remove secrets first): " + (e && e.message) }; }
  $("stale").hidden = true;
  if (!r.ok) {
    $("out").hidden = true; hasResult = false; setCopy(false);
    ["pkg", "tsc", "npmrc", "find", "notes", "sum"].forEach((id) => ($(id).textContent = ""));
    showStatus(`<div class="${r.empty ? "empty" : "error"}" role="${r.empty ? "status" : "alert"}">${esc(r.error)}</div>`);
    $("live").textContent = r.error;
    return;
  }
  showStatus("");
  if ($("dj").value !== EX_DJ || $("src").value !== EX_SRC) count("deno2node", "run-ok"); else count("deno2node", "run-example");
  const s = r.stats;
  $("sum").innerHTML =
    `<div class="crit"><b>${s.critical}</b>critical</div>` +
    `<div><b>${s.review}</b>to review</div>` +
    `<div><b>${s.denoRefs}</b>Deno references found</div>` +
    `<div><b>${s.imports}</b>imports flagged</div>` +
    `<div><b>${s.dependencies}</b>dependencies</div>`;
  const order = { danger: 0, warn: 1, info: 2 };
  const notes = [...r.notes].sort((a, b) => order[a.level] - order[b.level]);
  $("notes").innerHTML = notes.length
    ? notes.map((n) => `<div class="note ${n.level}"><span class="tag ${n.level}">${LABEL[n.level]}</span>${esc(n.text)}</div>`).join("")
    : `<div class="empty">No project-level notes.</div>`;
  $("find").innerHTML = r.findings.length
    ? r.findings.map((f) => `<div class="f ${f.sev}"><span class="tag ${f.sev}">${LABEL[f.sev]}</span><span class="ln">line ${f.line}:${f.col} · ${f.kind === "import" ? "import" : f.kind === "indirect" ? "indirect use" : f.kind === "meta" ? "import.meta" : "API"}</span> <b>${esc(f.message)}</b><div class="src">${esc(f.text)}</div><div class="fix">→ ${esc(f.fix)}</div>${f.imports ? `<div class="imp">${esc(f.imports)}</div>` : ""}</div>`).join("")
    : `<div class="empty">${$("src").value.trim() ? "This checker found no Deno APIs or Deno-specific imports in this file. It only knows the patterns in its table, so still test the migrated code." : "Paste a source file above to check its code."}</div>`;
  $("pkg").textContent = JSON.stringify(r.packageJson, null, 2);
  $("tsc").textContent = JSON.stringify(r.tsconfig, null, 2);
  $("npmrc").textContent = r.npmrc;
  $("npmrcCard").hidden = !r.npmrc;
  $("out").hidden = false; hasResult = true; setCopy(true);
  $("live").textContent = `Checked: ${s.critical} critical, ${s.review} to review.`;
}

$("go").addEventListener("click", run);
$("ex").addEventListener("click", () => {
  if (($("dj").value.trim() || $("src").value.trim()) && !confirm("Replace both boxes with the example?")) return;
  $("dj").value = EX_DJ; $("src").value = EX_SRC; run();
});
["dj", "src"].forEach((id) => $(id).addEventListener("input", () => { if (hasResult) { $("stale").hidden = false; setCopy(false); } }));
document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
  const name = b.getAttribute("aria-label").replace(/^Copy /, "");
  try { await navigator.clipboard.writeText($(b.dataset.copy).textContent); b.textContent = "Copied"; $("live").textContent = `${name} copied.`; }
  catch { b.textContent = "Select and copy"; $("live").textContent = "Copy failed — select the text and copy it manually."; }
  setTimeout(() => (b.textContent = "Copy"), 1500);
}));
setCopy(false);

const statsBox = document.getElementById("stats");
if (statsBox) {
  statsBox.checked = statsAllowed();
  onStatsChange((v) => { statsBox.checked = v; });
  statsBox.addEventListener("change", () => { setStatsAllowed(statsBox.checked); if (statsBox.checked) count("deno2node", "view"); });
}
count("deno2node", "view");
