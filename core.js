// deno2node core — pure functions, no I/O. Works in the browser and in Node (ESM).
// convert({ denoJson, code }) → { ok, error, packageJson, tsconfig, npmrc, findings, notes, stats }
export const VERSION = "0.3.0";
export const MAX_INPUT = 500_000;

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// ───────────────────────── JSONC ─────────────────────────
// Comments become a single space (so "1/*x*/2" stays two tokens and fails),
// trailing commas are removed only outside strings, BOM is stripped.
export function parseJsonc(text) {
  text = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let out = "", i = 0;
  const n = text.length;
  const skipWsAndComments = (j) => {
    for (;;) {
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === "/" && text[j + 1] === "/") { while (j < n && text[j] !== "\n") j++; continue; }
      if (text[j] === "/" && text[j + 1] === "*") {
        const e = text.indexOf("*/", j + 2);
        if (e < 0) throw new SyntaxError("Unterminated /* comment");
        j = e + 2; continue;
      }
      return j;
    }
  };
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') { if (text[j] === "\\") j++; j++; }
      if (j >= n) throw new SyntaxError("Unterminated string");
      out += text.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; out += " "; continue; }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e < 0) throw new SyntaxError("Unterminated /* comment");
      out += " "; i = e + 2; continue;
    }
    if (c === ",") {
      const j = skipWsAndComments(i + 1);
      const prev = out.replace(/\s+$/, "").slice(-1);
      if ((text[j] === "}" || text[j] === "]") && prev && !"[{,:".includes(prev)) { out += " "; i++; continue; }
    }
    out += c; i++;
  }
  return JSON.parse(out);
}

function validateConfig(cfg) {
  const errs = [];
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) return ["deno.json must be a JSON object."];
  if (cfg.imports !== undefined) {
    if (typeof cfg.imports !== "object" || cfg.imports === null || Array.isArray(cfg.imports)) errs.push('"imports" must be an object of string → string.');
    else for (const [k, v] of Object.entries(cfg.imports)) if (typeof v !== "string") errs.push(`"imports"."${k}" must be a string.`);
  }
  if (cfg.tasks !== undefined) {
    if (typeof cfg.tasks !== "object" || cfg.tasks === null || Array.isArray(cfg.tasks)) errs.push('"tasks" must be an object.');
    else for (const [k, v] of Object.entries(cfg.tasks)) {
      const okObj = v && typeof v === "object" && !Array.isArray(v) && (v.command === undefined || typeof v.command === "string") && (v.dependencies === undefined || (Array.isArray(v.dependencies) && v.dependencies.every(d => typeof d === "string")));
      if (typeof v !== "string" && !okObj) errs.push(`"tasks"."${k}" must be a string or { command, dependencies }.`);
    }
  }
  if (cfg.compilerOptions !== undefined && (typeof cfg.compilerOptions !== "object" || cfg.compilerOptions === null || Array.isArray(cfg.compilerOptions))) errs.push('"compilerOptions" must be an object.');
  if (cfg.name !== undefined && typeof cfg.name !== "string") errs.push('"name" must be a string.');
  if (cfg.exports !== undefined && typeof cfg.exports !== "string" && (typeof cfg.exports !== "object" || cfg.exports === null || Array.isArray(cfg.exports))) errs.push('"exports" must be a string or an object.');
  if (cfg.version !== undefined && typeof cfg.version !== "string") errs.push('"version" must be a string.');
  return errs;
}

// ───────────────────────── JS/TS lexer ─────────────────────────
// Returns `blanked`: same length as the source, with comment text and string/template/regex
// contents replaced by spaces (newlines kept), and `strings`: Map(openQuoteIndex → value).
export function lex(src) {
  const n = src.length;
  const b = src.split("");
  const strings = new Map(), templates = new Map();
  const blank = (s, e) => { for (let k = s; k < e; k++) if (b[k] !== "\n" && b[k] !== "\r") b[k] = " "; };
  let i = 0, lastSig = "", lastWord = "", unterminated = false, ambiguous = false;
  const braceStack = [], parenStack = [];
  const CTRL = new Set(["if", "while", "for", "with"]);
  const unesc = (j) => {             // returns [char | null (invalid), nextIndex] for a backslash escape at j
    const e = src[j + 1];
    if (e === "u" && src[j + 2] === "{") {
      const k = src.indexOf("}", j + 3);
      if (k < 0) return [null, j + 2];
      const hex = src.slice(j + 3, k), cp = parseInt(hex, 16);
      return [/^[0-9a-f]+$/i.test(hex) && cp <= 0x10FFFF ? String.fromCodePoint(cp) : null, k + 1];
    }
    if (e === "u") { const h = src.slice(j + 2, j + 6); return /^[0-9a-f]{4}$/i.test(h) ? [String.fromCharCode(parseInt(h, 16)), j + 6] : [null, j + 2]; }
    if (e === "x") { const h = src.slice(j + 2, j + 4); return /^[0-9a-f]{2}$/i.test(h) ? [String.fromCharCode(parseInt(h, 16)), j + 4] : [null, j + 2]; }
    const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
    return [map[e] ?? e ?? "", j + 2];
  };
  const regexAllowedAfterWord = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
  const readTemplate = (start) => {
    let j = start;
    while (j < n) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === "`") { blank(start, j); return { end: j + 1, expr: false, text: src.slice(start, j) }; }
      if (src[j] === "$" && src[j + 1] === "{") { blank(start, j); return { end: j + 2, expr: true }; }
      j++;
    }
    blank(start, n); unterminated = true; return { end: n, expr: false };
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") { let j = i; while (j < n && src[j] !== "\n") j++; blank(i, j); i = j; continue; }
    if (c === "/" && d === "*") { let e = src.indexOf("*/", i + 2); if (e < 0) { unterminated = true; e = n; } else e += 2; blank(i, e); i = e; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, v = "", bad = false;
      while (j < n && src[j] !== c && src[j] !== "\n") { if (src[j] === "\\") { const [ch, nx] = unesc(j); if (ch === null) bad = true; else v += ch; j = nx; continue; } v += src[j]; j++; }
      if (j >= n || src[j] !== c) unterminated = true;
      strings.set(i, bad ? null : v); blank(i + 1, Math.min(j, n)); i = j + 1; lastSig = c; lastWord = ""; continue;
    }
    if (c === "`") {
      const r = readTemplate(i + 1);
      if (!r.expr && r.text !== undefined) { let v = "", j = i + 1, bad = false; while (j < i + 1 + r.text.length) { if (src[j] === "\\") { const [ch, nx] = unesc(j); if (ch === null) bad = true; else v += ch; j = nx; } else { v += src[j]; j++; } } templates.set(i, bad ? null : v); }
      if (r.expr) braceStack.push("t");
      i = r.end; lastSig = "`"; lastWord = ""; continue;
    }
    if (c === "{") { braceStack.push("b"); lastSig = c; lastWord = ""; i++; continue; }
    if (c === "}") {
      const top = braceStack.pop();
      if (top === "t") { const r = readTemplate(i + 1); if (r.expr) braceStack.push("t"); i = r.end; lastSig = "`"; lastWord = ""; continue; }
      lastSig = c; lastWord = ""; i++; continue;
    }
    if (c === "/") {
      const afterBrace = lastSig === "}";
      if (afterBrace) ambiguous = true;
      const regexOk = (afterBrace && !/[\s=]/.test(d ?? " ")) || lastSig === "" || "(,=:[!&|?{;+-*%<>~^".includes(lastSig) || regexAllowedAfterWord.has(lastWord);
      if (regexOk) {
        let j = i + 1, inClass = false;
        while (j < n && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") inClass = true; else if (src[j] === "]") inClass = false;
          else if (src[j] === "/" && !inClass) break;
          j++;
        }
        blank(i + 1, j); i = j + 1; while (i < n && /[a-z]/i.test(src[i])) i++;
        lastSig = "/"; lastWord = ""; continue;
      }
    }
    if (c === "(") { parenStack.push(lastWord); lastSig = c; lastWord = ""; i++; continue; }
    if (c === ")") { const w = parenStack.pop(); lastSig = CTRL.has(w) ? "(" : ")"; lastWord = ""; i++; continue; }
    if ((c === "+" || c === "-") && d === c) { const operand = lastSig === "a" || lastSig === ")" || lastSig === "]"; lastSig = operand ? ")" : c; lastWord = ""; i += 2; continue; }
    if (/[A-Za-z_$]/.test(c)) { let j = i; while (j < n && /[\w$]/.test(src[j])) j++; lastWord = src.slice(i, j); lastSig = "a"; i = j; continue; }
    if (!/\s/.test(c)) { lastSig = c; lastWord = ""; }
    i++;
  }
  return { blanked: b.join(""), strings, templates, unterminated, ambiguous };
}

function lineIndex(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  return (off) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= off) lo = m; else hi = m - 1; }
    const end = lo + 1 < starts.length ? starts[lo + 1] - 1 : src.length;
    return { line: lo + 1, col: off - starts[lo] + 1, lineText: src.slice(starts[lo], end).replace(/\r$/, "") };
  };
}

// ───────────────────────── mappings ─────────────────────────
export const STD_MAP = {
  "@std/path": { node: "node:path", note: "Most functions (join, resolve, dirname, basename, extname, relative) exist in node:path with the same names; @std/path/posix → path.posix, @std/path/windows → path.win32. Check each imported symbol." },
  "@std/fs": { node: "node:fs/promises", note: "Not 1:1: exists → access()/stat(); ensureDir → mkdir(p, { recursive: true }); walk → readdir(p, { recursive: true, withFileTypes: true }) lists every entry, but walk's options (exts, match, skip, maxDepth, followSymlinks, includeDirs) must be reimplemented; copy → cp(src, dest, { recursive: true }); emptyDir has no direct equivalent." },
  "@std/assert": { node: "node:assert/strict", note: "assertEquals → assert.deepStrictEqual; assert → assert.ok; assertThrows → assert.throws; assertRejects → assert.rejects; assertStringIncludes(a, b) → assert.ok(a.includes(b)). Messages and diff output differ." },
  "@std/testing": { node: "node:test", note: "bdd describe/it → node:test describe/it; spies/stubs → node:test mock (API differs); snapshot testing → t.assert.snapshot (newer Node versions, different file format)." },
  "@std/dotenv": { node: "process.loadEnvFile()", note: "load() → process.loadEnvFile(path) or node --env-file=path (values go straight into process.env; existing variables are not overwritten). parse(text) → util.parseEnv(text) from node:util (Node 20.12+/21.7+)." },
  "@std/http": { node: "node:http", note: "No equivalent of serveDir/serveFile/STATUS_CODE helpers; use node:http or a framework (e.g. Hono with @hono/node-server and its serveStatic)." },
  "@std/encoding": { node: "Buffer", note: "encodeBase64(x) → Buffer.from(x).toString('base64'); decodeBase64(s) → Buffer.from(s, 'base64'); encodeHex → toString('hex'). Other encodings: check each symbol." },
  "@std/cli": { node: "node:util parseArgs", note: "parseArgs from @std/cli and node:util have different option schemas and return shapes ({ values, positionals } in Node)." },
  "@std/flags": { node: "node:util parseArgs", note: "Deprecated module; node:util parseArgs has a different option schema." },
  "@std/fmt": { node: "node:util styleText", note: "colors: util.styleText('red', text) (Node 20.12+/21.7+); bytes/duration formatting have no built-in equivalent." },
  "@std/uuid": { node: "crypto.randomUUID()", note: "v4.generate() → crypto.randomUUID(); validate/other versions → the 'uuid' npm package (npm install uuid)." },
  "@std/crypto": { node: "globalThis.crypto", note: "Web Crypto (crypto.subtle, crypto.getRandomValues) is global in Node 19+. @std/crypto extras (e.g. extra digest algorithms) need node:crypto or a library." },
  "@std/streams": { node: "web streams", note: "ReadableStream/TransformStream are global in Node 18+; @std/streams helpers (toText, mergeReadableStreams…) need manual replacements." },
  "@std/async": { node: "node:timers/promises", note: "delay(ms) → setTimeout(ms) from node:timers/promises; debounce/retry/pooledMap have no built-in equivalent." },
  "@std/yaml": { npm: ["yaml"], note: "Candidate: the 'yaml' npm package (parse/stringify; options differ)." },
  "@std/toml": { npm: ["smol-toml"], note: "Candidate: 'smol-toml' (parse/stringify)." },
  "@std/csv": { npm: ["csv-parse", "csv-stringify"], note: "Candidates: 'csv-parse' (parse) and 'csv-stringify' (stringify); options and sync/async APIs differ." },
  "@std/semver": { npm: ["semver"], note: "Candidate: the 'semver' npm package; function names and object shapes differ." },
};

const LB = "(?<![\\w$]|\\.\\s*)";
const R = (re, sev, fix, imp = "") => ({ re: new RegExp(LB + re.source.replace(/^\\b/, ""), "g"), sev, fix, imp });
export const API_RULES = [
  R(/\bDeno\.readTextFileSync\b/, "info", () => "readFileSync(path, 'utf8')", "import { readFileSync } from 'node:fs';"),
  R(/\bDeno\.readTextFile\b/, "info", () => "await readFile(path, 'utf8')", "import { readFile } from 'node:fs/promises';"),
  R(/\bDeno\.writeTextFileSync\b/, "info", () => "writeFileSync(path, text) — Deno options: append: true → { flag: 'a' }; createNew: true → { flag: 'wx' }; create: false (file must already exist) → open the file without O_CREAT, e.g. open(path, constants.O_WRONLY | constants.O_TRUNC), or O_WRONLY | O_APPEND when append: true — it fails with ENOENT if the file is missing, so no separate existence check is needed; mode → { mode }", "import { writeFileSync } from 'node:fs';"),
  R(/\bDeno\.writeTextFile\b/, "info", () => "await writeFile(path, text) — Deno options: append: true → { flag: 'a' }; createNew: true → { flag: 'wx' }; create: false (file must already exist) → open the file without O_CREAT, e.g. open(path, constants.O_WRONLY | constants.O_TRUNC), or O_WRONLY | O_APPEND when append: true — it fails with ENOENT if the file is missing, so no separate existence check is needed; mode → { mode }", "import { writeFile } from 'node:fs/promises';"),
  R(/\bDeno\.readFileSync\b/, "info", () => "readFileSync(path) — returns a Buffer (a Uint8Array subclass; note Buffer.slice() shares memory, unlike Uint8Array.slice())", "import { readFileSync } from 'node:fs';"),
  R(/\bDeno\.readFile\b/, "info", () => "await readFile(path) — returns a Buffer (a Uint8Array subclass; note Buffer.slice() shares memory, unlike Uint8Array.slice())", "import { readFile } from 'node:fs/promises';"),
  R(/\bDeno\.writeFileSync\b/, "info", () => "writeFileSync(path, data) — Deno options: append: true → { flag: 'a' }; createNew: true → { flag: 'wx' }; create: false (file must already exist) → open the file without O_CREAT, e.g. open(path, constants.O_WRONLY | constants.O_TRUNC), or O_WRONLY | O_APPEND when append: true — it fails with ENOENT if the file is missing, so no separate existence check is needed; mode → { mode }", "import { writeFileSync } from 'node:fs';"),
  R(/\bDeno\.writeFile\b/, "info", () => "await writeFile(path, data) — Deno options: append: true → { flag: 'a' }; createNew: true → { flag: 'wx' }; create: false (file must already exist) → open the file without O_CREAT, e.g. open(path, constants.O_WRONLY | constants.O_TRUNC), or O_WRONLY | O_APPEND when append: true — it fails with ENOENT if the file is missing, so no separate existence check is needed; mode → { mode }", "import { writeFile } from 'node:fs/promises';"),
  R(/\bDeno\.env\.get\b/, "info", () => "process.env[name] (undefined when unset)"),
  R(/\bDeno\.env\.set\b/, "info", () => "process.env[name] = value (values are coerced to strings)"),
  R(/\bDeno\.env\.has\b/, "info", () => "Object.hasOwn(process.env, name)"),
  R(/\bDeno\.env\.delete\b/, "info", () => "delete process.env[name]"),
  R(/\bDeno\.env\.toObject\b/, "info", () => "({ ...process.env })"),
  R(/\bDeno\.args\b/, "info", () => "process.argv.slice(2)"),
  R(/\bDeno\.exitCode\b/, "info", () => "process.exitCode"),
  R(/\bDeno\.exit\b/, "info", () => "process.exit(code) — 'unload' listeners do not exist in Node; use process.on('exit')"),
  R(/\bDeno\.cwd\b/, "info", () => "process.cwd()"),
  R(/\bDeno\.chdir\b/, "info", () => "process.chdir(dir)"),
  R(/\bDeno\.pid\b/, "info", () => "process.pid"),
  R(/\bDeno\.ppid\b/, "info", () => "process.ppid"),
  R(/\bDeno\.execPath\b/, "info", () => "process.execPath"),
  R(/\bDeno\.build\.os\b/, "warn", () => "process.platform — values differ: Deno 'windows' is 'win32' in Node ('darwin' and 'linux' are the same). Not a complete list — check every value you compare against."),
  R(/\bDeno\.build\.arch\b/, "warn", () => "process.arch — values differ: Deno 'x86_64' is 'x64' and 'aarch64' is 'arm64' in Node. Not a complete list — check every value you compare against."),
  R(/\bDeno\.build\b/, "warn", () => "process.platform / process.arch (values differ from Deno.build — check each field)"),
  R(/\bDeno\.version\b/, "warn", () => "Deno.version.v8 → process.versions.v8; Deno.version.deno and .typescript have no Node equivalent (use process.versions.node)"),
  R(/\bDeno\.hostname\b/, "info", () => "hostname()", "import { hostname } from 'node:os';"),
  R(/\bDeno\.osRelease\b/, "info", () => "release()", "import { release } from 'node:os';"),
  R(/\bDeno\.lstat\b/, "warn", () => "await lstat(path) — isFile/isDirectory are methods in Node (s.isFile()); Deno's isSymlink → s.isSymbolicLink(). Deno's mtime/atime/birthtime can be null, Node's are always Date objects; other field names (e.g. Deno ino/blocks can be null) may differ", "import { lstat } from 'node:fs/promises';"),
  R(/\bDeno\.stat\b/, "warn", () => "await stat(path) — isFile/isDirectory are methods in Node (s.isFile()); Deno's isSymlink → s.isSymbolicLink(). Deno's mtime/atime/birthtime can be null, Node's are always Date objects; other field names (e.g. Deno ino/blocks can be null) may differ", "import { stat } from 'node:fs/promises';"),
  R(/\bDeno\.mkdir\b/, "warn", () => "await mkdir(path, options) — copy the original options exactly: pass { recursive: true } only if the original call passes recursive: true, and translate mode the same way. Do not add recursive yourself.", "import { mkdir } from 'node:fs/promises';"),
  R(/\bDeno\.remove\b/, "warn", () => "Deletion — translate carefully: a file → await unlink(path); an empty directory → await rmdir(path); use await rm(path, { recursive: true }) ONLY where the original call explicitly passes recursive: true. Never add recursive or force yourself.", "import { unlink, rmdir, rm } from 'node:fs/promises';"),
  R(/\bDeno\.rename\b/, "info", () => "await rename(from, to)", "import { rename } from 'node:fs/promises';"),
  R(/\bDeno\.copyFile\b/, "info", () => "await copyFile(from, to)", "import { copyFile } from 'node:fs/promises';"),
  R(/\bDeno\.chmod\b/, "info", () => "await chmod(path, mode)", "import { chmod } from 'node:fs/promises';"),
  R(/\bDeno\.symlink\b/, "info", () => "await symlink(target, path, type) — on Windows pass 'dir' or 'file' as Deno's { type } option", "import { symlink } from 'node:fs/promises';"),
  R(/\bDeno\.realPath\b/, "info", () => "await realpath(path)", "import { realpath } from 'node:fs/promises';"),
  R(/\bDeno\.truncate\b/, "info", () => "await truncate(path, len)", "import { truncate } from 'node:fs/promises';"),
  R(/\bDeno\.readDir\b/, "warn", () => "await opendir(path) — an async iterable of Dirent, so `for await` still works; Dirent.isFile()/isDirectory()/isSymbolicLink() are methods, not properties", "import { opendir } from 'node:fs/promises';"),
  R(/\bDeno\.makeTempDir\b/, "info", () => "await mkdtemp(join(tmpdir(), 'prefix-')) — Deno's dir/prefix options become the path argument; mkdtemp has no suffix option", "import { mkdtemp } from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';"),
  R(/\bDeno\.makeTempFile\b/, "warn", () => "no direct equivalent — create a file inside a directory made with mkdtemp() (Deno's dir/prefix/suffix options must be rebuilt by hand)", "import { mkdtemp, writeFile } from 'node:fs/promises';"),
  R(/\bDeno\.open\b/, "warn", () => "await open(path, flags) → FileHandle. Deno's options object ({ read, write, append, create, truncate, createNew }) must be translated to a Node flags string such as 'r', 'r+', 'w', 'a' or 'wx'; Deno.FsFile methods (read, write, readable, writable, close) differ — rewrite each use", "import { open } from 'node:fs/promises';"),
  R(/\bDeno\.stdin\b/, "warn", () => "process.stdin is a Node stream; use Readable.toWeb(process.stdin) if the code expects a web ReadableStream", "import { Readable } from 'node:stream';"),
  R(/\bDeno\.stdout\b/, "warn", () => "process.stdout — write() takes strings or Buffers; .writable (web stream) → Writable.toWeb(process.stdout)", "import { Writable } from 'node:stream';"),
  R(/\bDeno\.stderr\b/, "warn", () => "process.stderr — write() takes strings or Buffers"),
  R(/\bDeno\.inspect\b/, "info", () => "inspect(value) — option names differ slightly", "import { inspect } from 'node:util';"),
  R(/\bDeno\.test\b/, "warn", () => "test(name, fn) from node:test, run with node --test. Deno-only options (permissions, sanitizeOps/Resources) have no equivalent; t.step → nested t.test", "import { test } from 'node:test';"),
  R(/\bDeno\.bench\b/, "warn", () => "no built-in equivalent — use a library such as tinybench or mitata"),
  R(/\bDeno\.serve\b/, "warn", () => "Not a drop-in for node:http — Node handlers receive (IncomingMessage, ServerResponse), not Request → Response. To keep the fetch-style handler: npm install @hono/node-server, then serve({ fetch: handler, port }). Deno.serve's hostname, TLS (cert/key), onListen and graceful shutdown options need separate handling", "import { serve } from '@hono/node-server';"),
  R(/\bDeno\.Command\b/, "warn", () => "spawn / execFile from node:child_process — not a drop-in: Deno's output() resolves with { code, success } even on a non-zero exit, while promisified execFile rejects; execFile buffers output (maxBuffer) and returns strings unless encoding: 'buffer'. Deno's cwd maps to spawn's cwd; Deno's env is added to the inherited environment, but Node's env option replaces it — pass { env: { ...process.env, ...env } }, or just { env } when the original uses clearEnv: true; stdin/stdout/stderr ('piped', 'inherit', 'null') map to the stdio option ('pipe', 'inherit', 'ignore'). Check exit codes explicitly", "import { spawn, execFile } from 'node:child_process';"),
  R(/\bDeno\.run\b/, "warn", () => "Deno.run was removed in Deno 2 — rewrite with spawn() from node:child_process", "import { spawn } from 'node:child_process';"),
  R(/\bDeno\.connectTls\b/, "warn", () => "tls.connect({ host, port }) — Node sockets are streams; Deno.Conn read/write/close differ", "import tls from 'node:tls';"),
  R(/\bDeno\.connect\b/, "warn", () => "net.connect({ host, port }) — Node sockets are streams; Deno.Conn read/write/close differ", "import net from 'node:net';"),
  R(/\bDeno\.listen\b/, "warn", () => "net.createServer(onConnection).listen(port) — the accept loop becomes an event handler", "import net from 'node:net';"),
  R(/\bDeno\.addSignalListener\b/, "info", () => "process.on(signal, handler)"),
  R(/\bDeno\.removeSignalListener\b/, "info", () => "process.off(signal, handler)"),
  R(/\bDeno\.errors\.NotFound\b/, "warn", () => "Node has no error classes for this — check err.code === 'ENOENT' instead of instanceof"),
  R(/\bDeno\.errors\.AlreadyExists\b/, "warn", () => "check err.code === 'EEXIST' instead of instanceof"),
  R(/\bDeno\.errors\.PermissionDenied\b/, "warn", () => "check err.code === 'EACCES' or 'EPERM' instead of instanceof"),
  R(/\bDeno\.errors\b/, "warn", () => "Deno error classes have no Node equivalent — compare err.code (e.g. 'ENOENT', 'EEXIST', 'EACCES')"),
  R(/\bDeno\.openKv\b/, "danger", () => "No equivalent in Node. Deno KV needs a replacement store (e.g. node:sqlite in Node 22.5+, Redis, or a hosted KV) and a data migration"),
  R(/\bDeno\.cron\b/, "danger", () => "No equivalent in Node. Use a scheduler library (e.g. node-cron) or your platform's scheduled jobs"),
  R(/\bDeno\.permissions\b/, "warn", () => "No equivalent. Node's --permission model is different and off by default. Review each check by hand — it may guard behaviour, so do not simply delete it"),
  R(/\bDeno\.mainModule\b/, "warn", () => "process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined — argv[1] is missing under node -e and the REPL", "import { pathToFileURL } from 'node:url';"),
  R(/\bimport\.meta\.main\b/, "warn", () => "process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href — argv[1] is missing under node -e and the REPL", "import { pathToFileURL } from 'node:url';"),
];

// ───────────────────────── specifiers ─────────────────────────
export function splitSpec(s) {
  const scoped = s.startsWith("@");
  const parts = s.split("/");
  let name = parts.slice(0, scoped ? 2 : 1).join("/");
  const sub = parts.slice(scoped ? 2 : 1).join("/");
  let version = "";
  const at = name.lastIndexOf("@");
  if (at > 0) { version = name.slice(at + 1); name = name.slice(0, at); }
  return { name, version, sub };
}

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const JSR_NAME = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

export function classify(spec) {
  if (spec.startsWith("node:")) return { kind: "node" };
  if (spec.startsWith("npm:")) {
    const { name, version, sub } = splitSpec(spec.slice(4).replace(/^\//, ""));
    return { kind: "npm", name, version, sub, valid: NPM_NAME.test(name) };
  }
  if (spec.startsWith("jsr:")) {
    const { name, version, sub } = splitSpec(spec.slice(4).replace(/^\//, ""));
    const std = Object.hasOwn(STD_MAP, name) ? STD_MAP[name] : undefined;
    return { kind: std ? "jsr-std" : "jsr", name, version, sub, std, valid: JSR_NAME.test(name) };
  }
  let m = spec.match(/^https?:\/\/esm\.sh\/(?:v\d+\/)?(?:stable\/)?([^?#]+)(?:\?([^#]*))?/);
  if (m) {
    const { name, version, sub } = splitSpec(m[1]);
    return { kind: "npm", name, version, sub, valid: NPM_NAME.test(name), from: "esm.sh", query: m[2] || "" };
  }
  m = spec.match(/^https?:\/\/deno\.land\/std(?:@[^/]+)?\/([^/]+)/);
  if (m) { const name = "@std/" + m[1].replace(/\.ts$/, ""); return { kind: "std-legacy", name, std: Object.hasOwn(STD_MAP, name) ? STD_MAP[name] : undefined }; }
  if (/^https?:\/\//.test(spec)) return { kind: "url" };
  if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) return { kind: "relative", tsx: /\.tsx$/.test(spec), ts: /\.(m|c)?ts$/.test(spec) };
  if (spec.startsWith("#")) return { kind: "subpath" };
  return { kind: "bare" };
}

const jsrNpm = (name) => { const [scope, pkg] = name.replace(/^@/, "").split("/"); return `@jsr/${scope}__${pkg}`; };

// ───────────────────────── tasks ─────────────────────────
// Tasks are NOT converted automatically (too many unsafe edge cases). Each one is listed for manual conversion.
export function describeTask(name, command, deps) {
  const msgs = [];
  const raw = String(command || "");
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat) msgs.push({ level: "warn", text: `Task "${name}": convert by hand. Original command:\n${raw.trim()}` });
  if (deps.length) msgs.push({ level: "warn", text: `Task "${name}" depends on: ${deps.join(", ")} — recreate the order by hand (Deno may run dependencies in parallel).` });
  // No permission inference: shell quoting, "--" and argument positions make it unreliable. Show the command and ask for review.
  if (/(^|[\s;&|(])deno(\s|$)/.test(flat)) {
    msgs.push({ level: "danger", text: `Task "${name}" runs Deno. Deno blocks file, network, environment and subprocess access unless the command grants it; Node has no such sandbox by default. Check the permission flags in the original command by hand before relying on the converted script.` });
    const offline = flat.match(/(?:^|\s)--(?:cached-only|no-remote|no-npm|frozen|lock)\S*/g);
    if (offline) msgs.push({ level: "warn", text: `Task "${name}" mentions Deno runtime restrictions (${offline.map(x => x.trim()).join(" ")}). Node has no direct runtime equivalent — decide how to enforce lockfile and offline behaviour in your install step (for example npm ci for lockfile-exact installs, npm install --offline for cache-only installs).` });
  }
  return msgs;
}

// ───────────────────────── main ─────────────────────────
export function convert({ denoJson = "", code = "" } = {}) {
  const notes = [], findings = [];
  const result = { ok: false, error: null, empty: false, packageJson: null, tsconfig: null, npmrc: "", findings, notes, stats: {} };
  if (!denoJson.trim() && !code.trim()) { result.error = "Paste a deno.json and/or a source file first."; result.empty = true; return result; }
  if (denoJson.length > MAX_INPUT || code.length > MAX_INPUT) { result.error = `Input too large (limit ${MAX_INPUT.toLocaleString("en-US")} characters per box).`; return result; }
  code = code.replace(/\r\n?/g, "\n");

  let cfg = {};
  if (denoJson.trim()) {
    try { cfg = parseJsonc(denoJson); }
    catch (e) { result.error = "deno.json could not be parsed: " + e.message; return result; }
    const errs = validateConfig(cfg);
    if (errs.length) { result.error = "deno.json is not valid: " + errs.join(" "); return result; }
  }
  const warned = new Set();
  const note = (level, text) => { if (!warned.has(text)) { warned.add(text); notes.push({ level, text }); } };
  if (cfg.importMap !== undefined) note("warn", `deno.json points to an external import map (${JSON.stringify(cfg.importMap)}). This checker does not read it — paste its "imports" into deno.json to include them.`);

  const importMap = Object.create(null);
  for (const [k, v] of Object.entries(cfg.imports || {})) {
    if (BAD_KEYS.has(k) || k === "" || k === "#" || k === "/") { note("warn", `Ignored unusable import-map key "${k}".`); continue; }
    importMap[k] = v;
  }

  // dependencies
  const deps = new Map();          // key → { value, real }
  const versionsSeen = new Map();
  const jsrPkgs = new Map();
  const PRE = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
  const SEMVER = String.raw`(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*|x|\*)){0,2}(?:-${PRE}(?:\.${PRE})*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
  const RANGE = String.raw`(?:[\^~]?${SEMVER}|(?:>=|<=|>|<|=)\s*${SEMVER}(?:\s+(?:>=|<=|>|<)\s*${SEMVER})?|\*|x)`;
  const JSR_VERSION_RE = new RegExp(`^${RANGE}(?:\\s*\\|\\|\\s*${RANGE})*$`);
  const NPM_VERSION_RE = new RegExp(`^(?:${RANGE}(?:\\s*\\|\\|\\s*${RANGE})*|[a-z][a-z0-9-]*)$`);
  const addDep = (key, value, real, version) => {
    if (BAD_KEYS.has(key)) return false;
    const prev = deps.get(key);
    if (prev && prev.real !== real) { note("warn", `Dependency name "${key}" is used for two different packages (${prev.real} and ${real}). The first one was kept — rename one alias.`); return false; }
    if (!versionsSeen.has(real)) versionsSeen.set(real, new Set());
    versionsSeen.get(real).add(version || "(unpinned)");
    if (!prev) deps.set(key, { value, real });
    return true;
  };
  const depFor = (c, alias) => {
    const key = alias && NPM_NAME.test(alias) && !BAD_KEYS.has(alias) ? alias : c.name;
    if (c.kind === "npm") {
      if (!c.valid) { note("warn", `"${c.name}" is not a valid npm package name — check it.`); return false; }
      if (c.version && !NPM_VERSION_RE.test(c.version)) { note("warn", `"${c.name}@${c.version}": unrecognized version — check it before installing.`); return false; }
      if (!c.version) note("warn", `npm package "${c.name}" has no version — pin one in package.json.`);
      if (c.from === "esm.sh" && c.query) note("warn", `esm.sh options (${c.query}) for ${c.name} are not carried over — check what they did (e.g. ?dev, ?target, ?deps).`);
      const ver = c.version || "latest";
      return addDep(key, key === c.name ? ver : `npm:${c.name}@${ver}`, `npm:${c.name}`, c.version);
    }
    if (c.kind === "jsr") {
      if (!c.valid) { note("warn", `"${c.name}" is not a valid JSR package name — check it.`); return false; }
      if (c.version && !JSR_VERSION_RE.test(c.version)) { note("warn", `JSR "${c.name}@${c.version}": unrecognized version — check it.`); return false; }
      if (!c.version) note("warn", `JSR package "${c.name}" has no version — pin one.`);
      const ok = addDep(key, `npm:${jsrNpm(c.name)}@${c.version || "latest"}`, `jsr:${c.name}`, c.version);
      if (ok) { jsrPkgs.set(c.name, c.version); note("warn", `JSR package ${c.name}: packages written for Deno may themselves use Deno APIs — check that it supports Node before relying on it.`); }
      return ok;
    }
    if ((c.kind === "jsr-std" || c.kind === "std-legacy") && c.std && c.std.npm) {
      const added = c.std.npm.filter(p => addDep(p, "latest", `npm:${p}`, ""));
      if (added.length) note("info", `${c.name} → candidate npm package(s) ${added.join(", ")} added unpinned ("latest") — pin versions and check the API.`);
      return added.length > 0;
    }
    if (c.kind === "std-legacy" && !c.std) { note("warn", `${c.name} (deno.land/std) has no mapping in this checker — find a Node or npm replacement by hand.`); return false; }
    return false;
  };

  // import map
  const pkgImports = Object.create(null);
  const aliasIsDep = new Set();
  const rejected = new Map();   // alias → reason (used when source imports go through it)
  const accepted = new Map();   // relative alias → "#name" replacement prefix
  const badTarget = (t) => /%/.test(t) || /(^|\/)\.\.?(\/|$)/.test(t.slice(2)) || /(^|\/)node_modules(\/|$)/i.test(t);
  for (const [alias, target] of Object.entries(importMap)) {
    const c = classify(target);
    if (c.kind === "npm" || c.kind === "jsr") {
      if (alias.endsWith("/") || c.sub) { depFor(c); rejected.set(alias, `import "${c.name}${c.sub ? "/" + c.sub : ""}…" directly`); note("warn", `Alias "${alias}" → ${target}: import "${c.name}${c.sub ? "/" + c.sub : ""}…" directly in Node and update those import lines.`); continue; }
      const validAlias = NPM_NAME.test(alias) && !BAD_KEYS.has(alias);
      if (depFor(c, alias) && validAlias) {
        aliasIsDep.add(alias);
        if (alias !== c.name) note("info", `Alias "${alias}" is kept as an npm alias dependency ("${alias}": "npm:${c.kind === "jsr" ? jsrNpm(c.name) : c.name}@…"), so imports of "${alias}" keep working.`);
      } else if (!validAlias) { rejected.set(alias, `replace "${alias}" with "${c.name}"`); note("warn", `Alias "${alias}" is not a valid npm name — replace imports of "${alias}" with "${c.name}".`); }
    } else if (c.kind === "jsr-std" || c.kind === "std-legacy") {
      depFor(c);
      note("warn", `Import-map entry "${alias}" → ${target}: Node has no ${c.name}; ${c.std ? `candidate replacement: ${c.std.node || c.std.npm.join(" / ")}` : "find a replacement by hand"}. Each import line that uses it is listed below.`);
    } else if (c.kind === "relative") {
      const why = !target.startsWith("./") || badTarget(target) ? `package.json "imports" targets must stay inside the package (start with "./", no "." or ".." segments, no encoded characters, no node_modules)`
        : alias.endsWith("/") !== target.endsWith("/") ? "a prefix alias and its target must both end with \"/\""
        : null;
      const name = alias.replace(/^[@#]+/, "").replace(/\/$/, "");
      const why2 = why || (!name || !/^[\w.-]+(\/[\w.-]+)*$/.test(name) ? "it cannot become a package.json \"imports\" key" : null);
      if (why2) { rejected.set(alias, "use a relative import"); note("warn", `Alias "${alias}" → ${target} was not converted: ${why2}. Use relative imports instead.`); continue; }
      const key = "#" + name + (alias.endsWith("/") ? "/*" : "");
      const val = alias.endsWith("/") ? target + "*" : target;
      if (pkgImports[key]) { rejected.set(alias, "use a relative import"); note("warn", `Alias "${alias}" was not converted: another alias already maps to "${key}". Use relative imports for it.`); continue; }
      pkgImports[key] = val;
      accepted.set(alias, "#" + name + (alias.endsWith("/") ? "/" : ""));
      note("warn", `Alias "${alias}" → package.json "imports" key "${key}". Change imports that start with "${alias}" to start with "#${name}${alias.endsWith("/") ? "/" : ""}".`);
    } else if (c.kind === "url") {
      rejected.set(alias, "Node cannot import URLs");
      note("danger", `URL import "${alias}" → ${target}: Node cannot import from URLs. Find the npm package or vendor the file.`);
    } else if (c.kind === "node") {
      note("info", `Alias "${alias}" → ${target}: replace imports of "${alias}" with "${target}".`);
    } else {
      rejected.set(alias, "convert by hand");
      note("warn", `Alias "${alias}" → ${target}: this kind of target is not converted — convert it by hand.`);
    }
  }

  // tasks (listed, never converted)
  const LIFECYCLE = new Set(["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack", "preuninstall", "uninstall", "postuninstall"]);
  for (const [name, t] of Object.entries(cfg.tasks || {})) {
    if (BAD_KEYS.has(name)) { note("warn", `Ignored suspicious task name "${name}".`); continue; }
    const command = typeof t === "string" ? t : t.command;
    const dl = typeof t === "object" && Array.isArray(t.dependencies) ? t.dependencies : [];
    describeTask(name, command, dl).forEach(m => note(m.level, m.text));
    if (LIFECYCLE.has(name)) note("danger", `Task "${name}" has an npm lifecycle name — if you add it to package.json scripts, npm runs it automatically on install/publish. Rename it.`);
  }
  if (Object.keys(cfg.tasks || {}).length) note("info", "Tasks are listed for manual conversion only — this checker does not write them into package.json scripts.");

  // source scan
  let hasTsx = false;
  if (code.trim()) {
    const { blanked, strings, templates, unterminated, ambiguous } = lex(code);
    if (ambiguous) note("warn", "A \"/\" right after \"}\" can be division or the start of a regular expression; the checker guessed from the next character. Double-check findings on those lines.");
    if (unterminated) note("warn", "The source has an unterminated comment, string or template — results after that point may be incomplete.");
    const pos = lineIndex(code);
    const push = (off, f) => { const p = pos(off); findings.push({ line: p.line, col: p.col, text: p.lineText.trim(), ...f }); };
    const resolve = (spec) => {
      if (importMap[spec] !== undefined) return { resolved: importMap[spec], alias: spec, exact: true };
      let best = null;
      for (const k of Object.keys(importMap)) if (k.endsWith("/") && spec.startsWith(k) && (!best || k.length > best.length)) best = k;
      if (best) return { resolved: importMap[best] + spec.slice(best.length), alias: best, exact: false };
      return { resolved: spec, alias: null };
    };
    const handleSpec = (spec, qIdx, typeOnly) => {
      if (spec === null) { push(qIdx, { kind: "import", sev: "warn", message: "Import specifier with an invalid escape sequence", fix: "The module name cannot be decoded — fix it by hand. No dependency was added for it." }); return; }
      const r = resolve(spec);
      if (r.alias && r.exact && aliasIsDep.has(r.alias)) return;
      if (r.alias && rejected.has(r.alias)) { push(qIdx, { kind: "import", sev: "warn", message: `Import through alias "${r.alias}" (not converted)`, fix: `${rejected.get(r.alias)} — this import needs a manual rewrite.` }); return; }
      if (r.alias && accepted.has(r.alias)) { const rest = r.exact ? "" : spec.slice(r.alias.length); if (badTarget(r.resolved) || /\\/.test(r.resolved) || /%|(^|\/)\.\.?(\/|$)|(^|\/)node_modules(\/|$)/i.test(rest)) { push(qIdx, { kind: "import", sev: "warn", message: `Alias "${r.alias}" with path "${rest}"`, fix: "The resolved alias path contains an unsupported path segment (\".\", \"..\" or node_modules), an encoded character or a backslash. Rewrite this import manually as a relative path." }); return; } push(qIdx, { kind: "import", sev: "warn", message: `Alias "${r.alias}" → ${r.resolved}`, fix: `Change the specifier to "${accepted.get(r.alias)}${rest}".` }); return; }
      const c = classify(r.resolved);
      const via = r.alias && r.alias.replace(/\/$/, "") !== c.name ? ` (via alias "${r.alias}")` : "";
      if (c.kind === "npm") {
        const okDep = depFor(c);
        push(qIdx, { kind: "import", sev: okDep ? "info" : "warn", message: `${c.from === "esm.sh" ? "esm.sh URL" : "npm: specifier"}${via} → npm package ${c.name}${c.version ? "@" + c.version : ""}`, fix: okDep ? `import "${c.sub ? c.name + "/" + c.sub : c.name}"` + (typeOnly ? " — type-only import; the package may only need to be a devDependency" : "") : "Fix the package name or version first (see notes)." });
      } else if ((c.kind === "jsr-std" || c.kind === "std-legacy") && c.std) {
        depFor(c);
        const target = c.std.node || c.std.npm.join(" / ");
        push(qIdx, { kind: "import", sev: "warn", message: `${c.name}${c.sub ? "/" + c.sub : ""}${c.kind === "std-legacy" ? " (deno.land/std URL)" : ""}${via} → candidate: ${target}`, fix: c.std.note + (c.kind === "std-legacy" ? " deno.land/std versions do not map automatically to @std/* versions." : "") });
      } else if (c.kind === "jsr" || c.kind === "jsr-std") {
        const okDep = depFor(c);
        push(qIdx, { kind: "import", sev: "warn", message: `JSR package ${c.name}${via}`, fix: c.valid && okDep ? `Install with: npx jsr add ${c.name}${c.version ? "@" + c.version : ""} — then import "${c.name}${c.sub ? "/" + c.sub : ""}". JSR packages written for Deno may themselves use Deno APIs — check that it supports Node.` : "Invalid JSR name or version — fix it first (see notes)." });
      } else if (c.kind === "std-legacy") {
        depFor(c);
        push(qIdx, { kind: "import", sev: "warn", message: `${c.name} (deno.land/std URL)${via}`, fix: "No mapping in this checker — find a Node or npm replacement by hand." });
      } else if (c.kind === "url") push(qIdx, { kind: "import", sev: "danger", message: `URL import${via}: Node cannot import from http(s) URLs`, fix: "Find the npm package, or download the file into the project." });
      else if (c.kind === "relative") {
        if (c.tsx) { hasTsx = true; push(qIdx, { kind: "import", sev: "warn", message: "Import of a .tsx file", fix: "Node's type stripping does not support .tsx/JSX — add a build step (tsc, esbuild) or run with tsx." }); }
        else if (c.ts && !r.alias) push(qIdx, { kind: "import", sev: "info", message: "Relative import with a .ts extension", fix: 'Works with Node 22.18+ type stripping; the tsconfig keeps "allowImportingTsExtensions" (with noEmit).' });
        else if (!r.alias && !/\.[cm]?[jt]sx?$|\.json$/.test(r.resolved)) push(qIdx, { kind: "import", sev: "warn", message: "Relative import without a file extension", fix: "Node ESM needs the full file name (e.g. ./utils.ts or ./utils/index.ts); directory imports are not resolved." });
      } else if (c.kind === "node") {
        if (r.alias) push(qIdx, { kind: "import", sev: "info", message: `Alias "${r.alias}" → ${r.resolved}`, fix: `import "${r.resolved}"` });
      } else if (c.kind === "subpath") push(qIdx, { kind: "import", sev: Object.keys(pkgImports).some(k => k === spec || (k.endsWith("/*") && spec.startsWith(k.slice(0, -1)))) ? "info" : "warn", message: `Subpath import "${spec}"`, fix: 'Make sure package.json "imports" defines it.' });
      else if (c.kind === "bare" && !r.alias) push(qIdx, { kind: "import", sev: "warn", message: `Unresolved bare import "${spec}"`, fix: "deno.json does not define it — add the package to package.json dependencies or fix the specifier." });
    };
    const IMPORT_RE = /(?<![\w$]|\.\s*)(?:import|export)\s+(type\s+)?(?:[\w$*{}\s,]+?\bfrom\s*)?(["'])/g;
    let m;
    while ((m = IMPORT_RE.exec(blanked))) {
      const qIdx = m.index + m[0].length - 1;
      const spec = strings.get(qIdx);
      if (strings.has(qIdx)) handleSpec(spec, qIdx, !!m[1]);
    }
    const DYN = /(?<![\w$]|\.\s*)import\s*\(\s*/g;
    while ((m = DYN.exec(blanked))) {
      const at = m.index + m[0].length, ch = code[at];
      const close = (ch === '"' || ch === "'" || ch === "`") ? blanked.indexOf(ch, at + 1) : -1;
      const literalOnly = close > 0 && /^\s*[),]/.test(blanked.slice(close + 1));
      if ((ch === '"' || ch === "'") && literalOnly && strings.has(at)) handleSpec(strings.get(at), at, false);
      else if (ch === "`" && literalOnly && templates.has(at)) handleSpec(templates.get(at), at, false);
      else push(m.index, { kind: "import", sev: "warn", message: "Computed dynamic import", fix: "The module name is built at runtime — check by hand which modules it can load." });
    }

    const covered = new Set();
    for (const rule of API_RULES) {
      rule.re.lastIndex = 0;
      let a;
      while ((a = rule.re.exec(blanked))) {
        if (covered.has(a.index)) continue;
        covered.add(a.index);
        const chain = blanked.slice(a.index).match(/^(?:import\s*\.\s*meta|Deno)(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+/);
        const full = chain ? chain[0].replace(/\s+/g, "") : a[0];
        const extra = full.length > a[0].replace(/\s+/g, "").length && !/^Deno\.(stdin|stdout|stderr|version|errors|permissions)\./.test(full);
        push(a.index, { kind: a[0].startsWith("import") ? "meta" : "api", sev: extra ? "warn" : rule.sev, message: extra ? full : a[0], fix: extra ? `This checker only recognizes ${a[0]} — check the rest (${full.slice(a[0].length)}) by hand. ${rule.fix()}` : rule.fix(), imports: rule.imp });
      }
    }
    const ANY = /(?<![\w$]|\.\s*)Deno\s*\??\.\s*([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)/g;
    let u;
    while ((u = ANY.exec(blanked))) if (!covered.has(u.index)) push(u.index, { kind: "api", sev: "warn", message: `Deno.${u[1].replace(/\s+/g, "")}`, fix: "Not in this checker's table — look up the Node equivalent by hand." });
    const IND = /(?<![\w$]|\.\s*)Deno\b(?!\s*\??\.)/g;
    while ((u = IND.exec(blanked))) push(u.index, { kind: "indirect", sev: "warn", message: "Indirect use of the Deno global", fix: "Destructuring, Deno[...] or passing Deno around cannot be checked automatically — review this line by hand." });
    findings.sort((x, y) => x.line - y.line || x.col - y.col);
  }

  for (const [name, vs] of versionsSeen) if (vs.size > 1) note("warn", `Version conflict for ${name}: ${[...vs].join(", ")}. The first one was used — pick one.`);
  if (code.trim() || Object.keys(cfg.tasks || {}).length) note("danger", "Security: Deno blocks file, network, environment and subprocess access unless it is granted. Node allows all of it by default, so code that ran with limited permissions in Deno will run with more access after the move.");
  if (findings.length) note("info", "The suggested replacements are usage examples, not text to paste over the highlighted expression — keep your own arguments, await and surrounding code.");

  // outputs
  const co = cfg.compilerOptions || {};
  if (co.jsx || hasTsx) note("warn", "JSX/.tsx is not supported by Node's type stripping — you need a build step (tsc, esbuild) or a runner such as tsx.");
  const KEPT = new Set(["strict", "jsx", "jsxImportSource"]);
  const dropped = Object.keys(co).filter(k => !KEPT.has(k));
  if (dropped.length) note("warn", `compilerOptions not carried over: ${dropped.join(", ")} — re-add the ones you need ("deno.*" lib entries are not needed; Node types come from @types/node).`);
  const dependencies = {};
  for (const [k, v] of deps) dependencies[k] = v.value;
  let name = "my-project", version = "0.1.0";
  if (typeof cfg.name === "string") { if (NPM_NAME.test(cfg.name)) name = cfg.name; else note("warn", `"${cfg.name}" is not a valid npm package name — used "my-project"; rename it.`); }
  if (typeof cfg.version === "string") { if (/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(cfg.version)) version = cfg.version; else note("warn", `Version "${cfg.version}" is not valid semver — used "0.1.0".`); }
  const pkg = {
    name, version,
    private: true,
    type: "module",
    engines: { node: ">=22.18.0" },
    scripts: { typecheck: "tsc --noEmit" },
    dependencies,
    devDependencies: { "@types/node": "^22.18.0", typescript: "^5.8.0" },
  };
  if (Object.keys(pkgImports).length) pkg.imports = { ...pkgImports };
  const badExport = (v) => v === null ? false : typeof v === "string" ? !v.startsWith("./") : Array.isArray(v) ? v.some(badExport) : typeof v === "object" ? Object.values(v).some(badExport) : true;
  if (cfg.exports !== undefined && badExport(cfg.exports)) note("warn", 'deno.json "exports" has values that are not strings starting with "./" — it was left out of the draft; write package.json "exports" by hand.');
  else if (cfg.exports !== undefined) {
    pkg.exports = cfg.exports;
    note("warn", "deno.json exports were copied as-is. Check every target path. If they point to .ts files, build to .js before publishing to npm — Node does not strip types inside node_modules.");
  }
  const compilerOptions = {
    target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
    strict: co.strict === false ? false : true,
    noEmit: true, allowImportingTsExtensions: true,
    verbatimModuleSyntax: true, erasableSyntaxOnly: true,
    skipLibCheck: true, types: ["node"],
  };
  const JSX = new Set(["preserve", "react", "react-jsx", "react-jsxdev", "react-native"]);
  if (co.jsx !== undefined) { if (typeof co.jsx === "string" && JSX.has(co.jsx)) compilerOptions.jsx = co.jsx; else note("warn", `compilerOptions.jsx ${JSON.stringify(co.jsx)} is not a valid TypeScript jsx setting — not copied.`); }
  if (co.jsxImportSource !== undefined) {
    if (typeof co.jsxImportSource !== "string" || !co.jsxImportSource) note("warn", "compilerOptions.jsxImportSource is not a string — not copied.");
    else if (compilerOptions.jsx === "react-jsx" || compilerOptions.jsx === "react-jsxdev") compilerOptions.jsxImportSource = co.jsxImportSource;
    else note("warn", `compilerOptions.jsxImportSource only applies with jsx "react-jsx" or "react-jsxdev" (got ${JSON.stringify(co.jsx)}) — not copied.`);
  }
  if (co.strict !== undefined && typeof co.strict !== "boolean") note("warn", "compilerOptions.strict is not true/false — used true.");
  if (code.trim() || denoJson.trim()) note("info", "Node runs .ts files by stripping types (Node 22.18+), but it does not read tsconfig.json: paths, JSX and other compiler settings are not applied at runtime. Only erasable syntax runs — enums, namespaces with values and parameter properties fail (erasableSyntaxOnly makes tsc report them), and decorators are not supported either.");

  if (jsrPkgs.size) {
    result.npmrc = "@jsr:registry=https://npm.jsr.io\n";
    note("info", `JSR packages (${[...jsrPkgs.keys()].join(", ")}) install from npm.jsr.io — add the .npmrc shown below, or run "npx jsr add <name>@<version>", which writes it for you.`);
  }

  result.ok = true;
  result.packageJson = pkg;
  result.tsconfig = { compilerOptions };
  result.stats = {
    critical: findings.filter(f => f.sev === "danger").length + notes.filter(n => n.level === "danger").length,
    review: findings.filter(f => f.sev === "warn").length + notes.filter(n => n.level === "warn").length,
    denoRefs: findings.filter(f => f.kind === "api" || f.kind === "indirect").length,
    imports: findings.filter(f => f.kind === "import").length,
    dependencies: Object.keys(dependencies).length,
  };
  return result;
}
