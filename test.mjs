// Run: node test.mjs
import { convert, parseJsonc, describeTask, lex, classify } from "./core.js";
import assert from "node:assert/strict";

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.error("FAIL:", name); throw e; } };
const api = (r, m) => r.findings.filter(f => f.kind === "api" && f.message === m);
const dj = (o) => JSON.stringify(o);

// ── JSONC
t("string with ', }' unchanged", () => assert.deepEqual(parseJsonc('{"a":"hello, }",}'), { a: "hello, }" }));
t("string with URL unchanged", () => assert.deepEqual(parseJsonc('{"u":"https://example.com/x"} // c'), { u: "https://example.com/x" }));
t("string with /* */ unchanged", () => assert.deepEqual(parseJsonc('{"c":"/* text */"}'), { c: "/* text */" }));
t("unterminated comment fails", () => assert.throws(() => parseJsonc('{"a":1 /* oops')));
t("comment between numbers fails", () => assert.throws(() => parseJsonc('{"a":1/*x*/2}')));
t("trailing commas removed outside strings", () => assert.deepEqual(parseJsonc('{"a":[1,2,],"b":"x,]",}'), { a: [1, 2], b: "x,]" }));
t("BOM and CRLF accepted", () => assert.deepEqual(parseJsonc('﻿{\r\n"a": 1\r\n}'), { a: 1 }));
t("comment then trailing comma", () => assert.deepEqual(parseJsonc('{"a":1, // x\n}'), { a: 1 }));
t("invalid imports type → clear config error, no drafts", () => {
  const r = convert({ denoJson: '{"imports":{"x":1}}' });
  assert.equal(r.ok, false); assert.match(r.error, /imports/); assert.equal(r.packageJson, null);
});
t("invalid imports array → error", () => assert.equal(convert({ denoJson: '{"imports":[]}' }).ok, false));
t("parse error → no drafts", () => { const r = convert({ denoJson: '{"a":' }); assert.equal(r.ok, false); assert.equal(r.packageJson, null); });
t("both inputs empty → empty state", () => { const r = convert({ denoJson: " ", code: "" }); assert.equal(r.ok, false); assert.equal(r.empty, true); });
t("__proto__ key ignored", () => { const r = convert({ denoJson: '{"imports":{"__proto__":"npm:x@1"}}' }); assert.equal(r.ok, true); assert.equal(Object.getPrototypeOf(r.packageJson.dependencies), Object.prototype); assert.equal(r.packageJson.dependencies.x, undefined); });

// ── source scanning
t("commented-out npm import → no dependency", () => { const r = convert({ code: '// import z from "npm:zod@3";\n/* import y from "npm:yaml@2" */' }); assert.equal(r.packageJson.dependencies.zod, undefined); assert.equal(r.packageJson.dependencies.yaml, undefined); });
t("import-looking text in a string → no dependency", () => { const r = convert({ code: 'const s = "import x from \'npm:evil@1\'";\nconst u = `import y from "npm:evil2@1"`;' }); assert.deepEqual(r.packageJson.dependencies, {}); });
t("multiline static import detected", () => { const r = convert({ code: 'import {\n  a,\n  b,\n} from "npm:lodash-es@4.17.21";' }); assert.equal(r.packageJson.dependencies["lodash-es"], "4.17.21"); assert.equal(r.findings.filter(f => f.kind === "import").length, 1); });
t("dynamic import detected", () => { const r = convert({ code: 'const m = await import("npm:chalk@5.3.0");' }); assert.equal(r.packageJson.dependencies.chalk, "5.3.0"); });
t("two Deno calls on one line → two findings", () => { const r = convert({ code: 'const a = Deno.cwd() + Deno.cwd();' }); assert.equal(api(r, "Deno.cwd").length, 2); });
t("known and unknown API on one line → both", () => { const r = convert({ code: 'Deno.cwd(); Deno.fooBar();' }); assert.equal(api(r, "Deno.cwd").length, 1); assert.equal(api(r, "Deno.fooBar").length, 1); });
t("URL string before a Deno call keeps the finding", () => { const r = convert({ code: 'fetch("https://example.com"); Deno.exit(1);' }); assert.equal(api(r, "Deno.exit").length, 1); });
t("Deno call inside a string → no finding", () => { const r = convert({ code: 'console.log("call Deno.exit(1) later");' }); assert.equal(r.findings.filter(f => f.kind === "api").length, 0); });
t("Deno call inside a comment → no finding", () => { const r = convert({ code: '// Deno.exit(1)\n/* Deno.serve() */\nconst x = 1;' }); assert.equal(r.findings.length, 0); });
t("Deno inside template expression is found", () => { const r = convert({ code: 'const s = `cwd: ${Deno.cwd()}`;' }); assert.equal(api(r, "Deno.cwd").length, 1); });
t("regex literal with quote does not break scan", () => { const r = convert({ code: 'const re = /"/g;\nDeno.exit(0);' }); assert.equal(api(r, "Deno.exit").length, 1); });
t("division is not a regex", () => { const r = convert({ code: 'const x = a / b; Deno.cwd(); const y = c / d;' }); assert.equal(api(r, "Deno.cwd").length, 1); });
t("destructuring flagged as indirect", () => { const r = convert({ code: 'const { env } = Deno;' }); assert.equal(r.findings.filter(f => f.kind === "indirect").length, 1); });
t("Deno['env'] flagged as indirect", () => { const r = convert({ code: 'const e = Deno["env"];' }); assert.equal(r.findings.filter(f => f.kind === "indirect").length, 1); });
t("line and column are reported", () => { const r = convert({ code: 'const a = 1;\n  Deno.cwd();' }); const f = api(r, "Deno.cwd")[0]; assert.equal(f.line, 2); assert.equal(f.col, 3); });

// ── dangerous mappings
for (const args of ["p", "p, { recursive: true }", "p, { recursive: false }", "p, { recursive: true && false }", "p, { recursive: trueValue }", "p, { ...opts }", "p, opts"]) {
  t(`Deno.remove(${args}) → never forces recursive`, () => { const f = api(convert({ code: `await Deno.remove(${args});` }), "Deno.remove")[0]; assert.match(f.fix, /ONLY where the original call explicitly passes recursive: true/); assert.match(f.fix, /Never add recursive or force/); assert.doesNotMatch(f.fix, /^await rm\(path, \{ recursive: true \}\)/); });
}
t("Deno.mkdir → copy options, never add recursive", () => { const f = api(convert({ code: 'await Deno.mkdir("d");' }), "Deno.mkdir")[0]; assert.match(f.fix, /Do not add recursive yourself/); });
t("Deno.serve is not called drop-in", () => { const f = api(convert({ code: 'Deno.serve(h);' }), "Deno.serve")[0]; assert.equal(f.sev, "warn"); assert.match(f.fix, /Not a drop-in/); });
t("Deno.openKv is danger", () => assert.equal(api(convert({ code: 'await Deno.openKv();' }), "Deno.openKv")[0].sev, "danger"));
t("Deno.permissions not 'remove'", () => assert.match(api(convert({ code: 'await Deno.permissions.query({name:"read"});' }), "Deno.permissions")[0].fix, /do not simply delete/));

// ── tasks (listed only, never converted)
const tnotes = (tasks) => convert({ denoJson: dj({ tasks }) });
t("tasks are never written to scripts", () => { const r = tnotes({ dev: "deno run -A main.ts", build: "vite build" }); assert.deepEqual(Object.keys(r.packageJson.scripts), ["typecheck"]); });
t("deno task → manual permission-review warning", () => { const m = describeTask("dev", "deno run --allow-read main.ts", []); assert.ok(m.some(x => x.level === "danger" && /Check the permission flags in the original command by hand/.test(x.text))); });
t("task with no permission flags → sandbox warning", () => assert.ok(describeTask("dev", "deno run main.ts", []).some(x => x.level === "danger")));
t("no permission inference from flags", () => { for (const c of ["deno run -A --deny-net main.ts", "deno run -- -A main.ts", "deno run main.ts -A", "deno test -A"]) { const m = describeTask("x", c, []); assert.ok(m.some(x => x.level === "danger")); assert.ok(!m.some(x => /full access in Deno|limited this task/.test(x.text))); } });
t("non-deno task gets no Deno warning", () => assert.ok(!describeTask("b", "vite build", []).some(x => x.level === "danger")));
t("restricted test task → warning", () => assert.ok(describeTask("t", "deno test --allow-read", []).some(x => x.level === "danger")));
t("source-only analysis → global security note", () => assert.ok(convert({ code: "Deno.cwd();" }).notes.some(n => n.level === "danger" && /^Security:/.test(n.text))));
t("--cached-only/--no-remote/--no-npm → warned", () => { const m = describeTask("s", "deno run --cached-only --no-remote --no-npm main.ts", []); assert.ok(m.some(x => /runtime restrictions/.test(x.text) && /--cached-only/.test(x.text) && /--no-npm/.test(x.text))); });
t("shell separators in dependency names never reach scripts", () => { const r = tnotes({ a: { dependencies: ["x; rm -rf /"] } }); assert.deepEqual(Object.keys(r.packageJson.scripts), ["typecheck"]); });
t("multiline command kept verbatim, not converted", () => { const m = describeTask("s", "deno run\n  main.ts", []); assert.ok(m[0].text.endsWith("deno run\n  main.ts")); });
t("lifecycle task name → critical note, not in scripts", () => { const r = tnotes({ postinstall: "vite build" }); assert.ok(r.notes.some(n => n.level === "danger" && /lifecycle/.test(n.text))); assert.equal(r.packageJson.scripts.postinstall, undefined); });
t("tsx task not converted", () => { const r = tnotes({ ui: "deno run App.tsx" }); assert.equal(r.packageJson.scripts.ui, undefined); });

// ── versions & aliases
t("npm:pkg@1.2.3 exact version retained", () => assert.equal(convert({ code: 'import x from "npm:pkg@1.2.3";' }).packageJson.dependencies.pkg, "1.2.3"));
t("npm:pkg@latest kept as tag", () => assert.equal(convert({ code: 'import x from "npm:pkg@latest";' }).packageJson.dependencies.pkg, "latest"));
t("caret range retained", () => assert.equal(convert({ code: 'import x from "npm:pkg@^2.1.0";' }).packageJson.dependencies.pkg, "^2.1.0"));
t("malformed version rejected", () => { const r = convert({ code: 'import x from "npm:pkg@1.2.3.4.x!";' }); assert.equal(r.packageJson.dependencies.pkg, undefined); assert.ok(r.notes.some(n => /unrecognized version/.test(n.text))); });
t("two packages under one alias key → warning, first kept", () => { const r = convert({ denoJson: dj({ imports: { lib: "npm:aaa@1.0.0" } }), code: 'import x from "npm:lib@2.0.0";' }); assert.equal(r.packageJson.dependencies.lib, "npm:aaa@1.0.0"); assert.ok(r.notes.some(n => /used for two different packages/.test(n.text))); });
t("./../ traversal rejected", () => { const r = convert({ denoJson: dj({ imports: { "x/": "./../shared/" } }) }); assert.equal(r.packageJson.imports, undefined); });
t("node_modules target rejected", () => { const r = convert({ denoJson: dj({ imports: { "x/": "./node_modules/x/" } }) }); assert.equal(r.packageJson.imports, undefined); });
t("prefix alias with non-slash target rejected", () => { const r = convert({ denoJson: dj({ imports: { "x/": "./src" } }) }); assert.equal(r.packageJson.imports, undefined); });
t("alias collision keeps first", () => { const r = convert({ denoJson: dj({ imports: { "@x/": "./a/", "#x/": "./b/" } }) }); assert.deepEqual(r.packageJson.imports, { "#x/*": "./a/*" }); assert.ok(r.notes.some(n => /already maps to/.test(n.text))); });
t("empty and # alias keys ignored", () => { const r = convert({ denoJson: dj({ imports: { "": "./a.ts", "#": "./b.ts" } }) }); assert.equal(r.packageJson.imports, undefined); });
t("external importMap warned", () => assert.ok(convert({ denoJson: dj({ importMap: "./import_map.json" }) }).notes.some(n => /external import map/.test(n.text))));
t("esm.sh query options warned", () => assert.ok(convert({ code: 'import x from "https://esm.sh/react@18.2.0?dev";' }).notes.some(n => /esm\.sh options/.test(n.text))));
t("conflicting versions → warning", () => { const r = convert({ code: 'import a from "npm:pkg@1.0.0";\nimport b from "npm:pkg@2.0.0";' }); assert.ok(r.notes.some(n => /Version conflict for npm:pkg/.test(n.text))); });
t("scoped npm name kept", () => assert.equal(convert({ code: 'import a from "npm:@scope/lib@1.0.0/sub";' }).packageJson.dependencies["@scope/lib"], "1.0.0"));
t("overlapping prefixes → longest wins", () => {
  const r = convert({ denoJson: dj({ imports: { "lib/": "./lib/", "lib/core/": "./src/core/" } }), code: 'import x from "lib/core/a.ts";' });
  const f = r.findings.find(f => f.kind === "import" && /Alias/.test(f.message)); assert.match(f.message, /"lib\/core\/" → \.\/src\/core\/a\.ts/);
});
t("directory alias → wildcard imports mapping", () => { const r = convert({ denoJson: dj({ imports: { "utils/": "./src/utils/" } }) }); assert.deepEqual(r.packageJson.imports, { "#utils/*": "./src/utils/*" }); });
t("alias to ../ is rejected with a warning", () => { const r = convert({ denoJson: dj({ imports: { "x/": "../shared/" } }) }); assert.equal(r.packageJson.imports, undefined); assert.ok(r.notes.some(n => /must stay inside the package/.test(n.text))); });
t("renamed npm alias kept as npm alias dep", () => { const r = convert({ denoJson: dj({ imports: { validator: "npm:zod@3.23.8" } }) }); assert.equal(r.packageJson.dependencies.validator, "npm:zod@3.23.8"); });
t("JSR alias → npm.jsr.io alias + .npmrc", () => { const r = convert({ denoJson: dj({ imports: { hono: "jsr:@hono/hono@^4.6.0" } }) }); assert.equal(r.packageJson.dependencies.hono, "npm:@jsr/hono__hono@^4.6.0"); assert.equal(r.npmrc.trim(), "@jsr:registry=https://npm.jsr.io"); });
t("jsr add includes version", () => { const f = convert({ code: 'import { x } from "jsr:@luca/cases@1.0.0";' }).findings[0]; assert.match(f.fix, /npx jsr add @luca\/cases@1\.0\.0/); });
t("invalid jsr name warned", () => { const r = convert({ code: 'import x from "jsr:@Bad_Name/x@1";' }); assert.ok(r.notes.some(n => /not a valid JSR/.test(n.text))); });
t("@std/csv adds both csv packages", () => { const r = convert({ code: 'import { parse } from "jsr:@std/csv@1";' }); assert.ok(r.packageJson.dependencies["csv-parse"] && r.packageJson.dependencies["csv-stringify"]); });
t("@std/path → candidate node:path, no dependency", () => { const r = convert({ code: 'import { join } from "jsr:@std/path@1";' }); assert.deepEqual(r.packageJson.dependencies, {}); assert.match(r.findings[0].message, /candidate: node:path/); });
t("legacy deno.land/std → no invented version", () => { const r = convert({ code: 'import { join } from "https://deno.land/std@0.200.0/path/mod.ts";' }); assert.match(r.findings[0].fix, /do not map automatically/); });

// ── lexer edge cases
t("regex after if(...) is not division", () => { const r = convert({ code: 'if (ok) /Deno.exit/.test(s);\nconst y = 1;' }); assert.equal(api(r, "Deno.exit").length, 0); });
t("division after postfix ++ keeps scanning", () => { const r = convert({ code: 'a++ / Deno.cwd();' }); assert.equal(api(r, "Deno.cwd").length, 1); });
t("escaped import specifier decoded", () => assert.equal(convert({ code: 'import x from "npm:\\u006codash@4.17.21";' }).packageJson.dependencies.lodash, "4.17.21"));
t("unterminated string → incomplete warning", () => assert.ok(convert({ code: 'const s = "abc\nDeno.cwd();' }).notes.some(n => /unterminated/.test(n.text))));
t("static template dynamic import resolved", () => assert.equal(convert({ code: 'await import(`npm:chalk@5.3.0`);' }).packageJson.dependencies.chalk, "5.3.0"));
t("computed dynamic import flagged", () => { const r = convert({ code: 'await import("npm:" + name);\nawait import(mod);' }); assert.equal(r.findings.filter(f => /Computed dynamic import/.test(f.message)).length, 2); });
t("obj.Deno.exit is not the Deno global", () => assert.equal(convert({ code: 'obj.Deno.exit(1);' }).findings.length, 0));
t("unknown nested member shown in full", () => assert.equal(api(convert({ code: 'Deno.foo.bar.baz();' }), "Deno.foo.bar.baz").length, 1));
t("CR-only line endings give right line numbers", () => { const f = api(convert({ code: 'const a = 1;\rDeno.cwd();' }), "Deno.cwd")[0]; assert.equal(f.line, 2); });
t("JSONC [,] rejected", () => assert.throws(() => parseJsonc('{"a":[,]}')));
t("JSONC {,} rejected", () => assert.throws(() => parseJsonc('{,}')));
t("JSONC CR-only comment", () => assert.deepEqual(parseJsonc('{"a":1 // c\r}'), { a: 1 }));
t("invalid exports type → error", () => assert.equal(convert({ denoJson: dj({ exports: 5 }) }).ok, false));
t("dropped compilerOptions listed", () => assert.ok(convert({ denoJson: dj({ compilerOptions: { lib: ["deno.window"], paths: {} } }) }).notes.some(n => /not carried over: lib, paths/.test(n.text))));
t("invalid name/version warned", () => { const r = convert({ denoJson: dj({ name: "Bad Name", version: "1.0" }) }); assert.equal(r.packageJson.name, "my-project"); assert.equal(r.packageJson.version, "0.1.0"); assert.equal(r.notes.filter(n => /not a valid npm package name|not valid semver/.test(n.text)).length, 2); });

// ── R4 regressions
t("create:false wording avoids existence check race", () => assert.match(api(convert({ code: 'await Deno.writeTextFile(p, t, { create: false });' }), "Deno.writeTextFile")[0].fix, /without O_CREAT/));
t("Command env merge advice", () => assert.match(api(convert({ code: 'new Deno.Command("ls", { env: { A: "1" } });' }), "Deno.Command")[0].fix, /\.\.\.process\.env/));
t("snippet usage note present", () => assert.ok(convert({ code: "Deno.cwd();" }).notes.some(n => /usage examples, not text to paste/.test(n.text))));
t("invalid jsx not copied", () => { const r = convert({ denoJson: dj({ compilerOptions: { jsx: 5 } }) }); assert.equal(r.tsconfig.compilerOptions.jsx, undefined); assert.ok(r.notes.some(n => /not a valid TypeScript jsx/.test(n.text))); });
t("nested invalid exports warned", () => assert.ok(convert({ denoJson: dj({ exports: { ".": { import: 5 } } }) }).notes.some(n => /left out of the draft/.test(n.text))));
t(">=1garbage rejected", () => assert.equal(convert({ code: 'import x from "npm:pkg@>=1garbage";' }).packageJson.dependencies.pkg, undefined));
t("valid range kept", () => assert.equal(convert({ code: 'import x from "npm:pkg@>=1.2.0 <2";' }).packageJson.dependencies.pkg, ">=1.2.0 <2"));
t("JSR rejects dist-tag version", () => assert.ok(convert({ code: 'import x from "jsr:@a/b@beta";' }).notes.some(n => /unrecognized version/.test(n.text))));
t("invalid npm alias does not hide source finding", () => { const r = convert({ denoJson: dj({ imports: { "Bad Alias": "npm:zod@3.23.8" } }), code: 'import z from "Bad Alias";' }); assert.ok(r.findings.some(f => /not converted/.test(f.message))); });
t("npm and jsr with same name are different packages", () => { const r = convert({ denoJson: dj({ imports: { "@a/b": "jsr:@a/b@1.0.0" } }), code: 'import x from "npm:@a/b@1.0.0";' }); assert.ok(r.notes.some(n => /two different packages/.test(n.text))); });
t("rejected JSR not in .npmrc", () => { const r = convert({ denoJson: dj({ imports: { lib: "npm:aaa@1.0.0" } }), code: 'import x from "jsr:@lib/x@1";' }); assert.equal(r.npmrc, "@jsr:registry=https://npm.jsr.io\n"); const r2 = convert({ denoJson: dj({ imports: { "@x/y": "npm:aaa@1.0.0" } }), code: 'import q from "jsr:@x/y@1.0.0";' }); assert.equal(r2.npmrc, ""); });
t("JSR alias gets Deno-API warning", () => assert.ok(convert({ denoJson: dj({ imports: { hono: "jsr:@hono/hono@^4.6.0" } }) }).notes.some(n => /may themselves use Deno APIs/.test(n.text))));
t("config-only std alias explained", () => assert.ok(convert({ denoJson: dj({ imports: { "@std/path": "jsr:@std/path@1" } }) }).notes.some(n => /Import-map entry "@std\/path"/.test(n.text))));
t("encoded traversal rejected", () => assert.equal(convert({ denoJson: dj({ imports: { "x/": "./%2e%2e/a/" } }) }).packageJson.imports, undefined));
t("rejected prefix alias not resolved in source", () => { const r = convert({ denoJson: dj({ imports: { "x/": "./src" } }), code: 'import a from "x/a.ts";' }); const f = r.findings.find(f => f.kind === "import"); assert.match(f.message, /not converted/); assert.doesNotMatch(JSON.stringify(r.findings), /srca\.ts/); });
t("collision-rejected alias flagged in source", () => { const r = convert({ denoJson: dj({ imports: { "@x/": "./a/", "#x/": "./b/" } }), code: 'import q from "#x/q.ts";' }); assert.ok(r.findings.some(f => /not converted/.test(f.message))); });
t("accepted alias gives exact replacement", () => { const r = convert({ denoJson: dj({ imports: { "utils/": "./src/utils/" } }), code: 'import h from "utils/h.ts";' }); assert.match(r.findings[0].fix, /"#utils\/h\.ts"/); });
t("unsupported alias target warned", () => assert.ok(convert({ denoJson: dj({ imports: { foo: "bar" } }) }).notes.some(n => /not converted — convert it by hand/.test(n.text))));
t("unresolved # and bare imports are Review", () => { const r = convert({ code: 'import a from "#lib";\nimport b from "left-pad";' }); assert.deepEqual(r.findings.map(f => f.sev), ["warn", "warn"]); });
t("task command shown verbatim", () => { const m = describeTask("s", 'echo "a  b"\ndeno run x.ts', []); assert.ok(m[0].text.includes('echo "a  b"\ndeno run x.ts')); });
t("offline flags wording mentions no runtime equivalent", () => assert.ok(describeTask("s", "deno run --cached-only main.ts", []).some(x => /no direct runtime equivalent/.test(x.text))));
t("out-of-range \\u{} does not throw", () => assert.doesNotThrow(() => convert({ code: 'const s = "\\u{FFFFFFFF}";' })));
t("static template import escapes decoded", () => assert.equal(convert({ code: 'await import(`npm:\\u006codash@4.17.21`);' }).packageJson.dependencies.lodash, "4.17.21"));
t("{} / Deno.cwd() is division", () => assert.equal(api(convert({ code: 'x = {} / Deno.cwd();' }), "Deno.cwd").length, 1));
t("obj . Deno.exit() ignored", () => assert.equal(convert({ code: 'obj . Deno.exit(1);' }).findings.length, 0));
t("known prefix with unknown member flagged", () => { const r = convert({ code: 'Deno.build.unknown; Deno.env.get.foo;' }); assert.ok(r.findings.some(f => f.message === "Deno.build.unknown" && /only recognizes/.test(f.fix))); assert.ok(r.findings.some(f => f.message === "Deno.env.get.foo")); });

// ── R4 regressions (REG-R4-01..10)
t("REG-R4-01 create:false never truncates on append", () => { const f = api(convert({ code: 'await Deno.writeTextFile(p, t, { create: false, append: true });' }), "Deno.writeTextFile")[0]; assert.match(f.fix, /O_WRONLY \| O_APPEND when append: true/); assert.doesNotMatch(f.fix, /'r\+'/); });
t("REG-R4-02 clearEnv mentioned", () => assert.match(api(convert({ code: 'new Deno.Command("ls", { clearEnv: true, env: {} });' }), "Deno.Command")[0].fix, /clearEnv: true/));
t("REG-R4-03 '--' then -A not read as full access", () => { const m = describeTask("x", "deno run -- -A main.ts", []); assert.ok(!m.some(x => /full access in Deno/.test(x.text))); });
t("REG-R4-04 malformed prerelease rejected", () => { for (const v of ["1.2.3-..", "1.2.3-01", "1.2.3+"]) assert.equal(convert({ code: `import x from "npm:pkg@${v}";` }).packageJson.dependencies.pkg, undefined, v); assert.equal(convert({ code: 'import x from "npm:pkg@1.2.3-beta.1";' }).packageJson.dependencies.pkg, "1.2.3-beta.1"); });
t("REG-R4-05 alias + traversal path not suggested", () => { const r = convert({ denoJson: dj({ imports: { "x/": "./src/x/" } }), code: 'import a from "x/../a.ts";' }); assert.doesNotMatch(r.findings[0].fix, /#x\/\.\./); assert.match(r.findings[0].fix, /Rewrite this import manually/); });
t("REG-R4-06 bad exports left out of draft", () => { const r = convert({ denoJson: dj({ exports: { ".": "mod.ts" } }) }); assert.equal(r.packageJson.exports, undefined); });
t("REG-R4-07 invalid escape → no dependency", () => { const r = convert({ code: 'import x from "npm:lo\\u00zzdash@1.0.0";' }); assert.deepEqual(r.packageJson.dependencies, {}); assert.ok(r.findings.some(f => /invalid escape/.test(f.message))); });
t("REG-R4-08 regex after block not scanned as code", () => { const r = convert({ code: 'if (a) {}\n/Deno.exit/.test(s);' }); assert.equal(api(r, "Deno.exit").length, 0); assert.ok(r.notes.some(n => /can be division or the start of a regular expression/.test(n.text))); });
t("REG-R4-09 jsxImportSource dropped with jsx react", () => { const r = convert({ denoJson: dj({ compilerOptions: { jsx: "react", jsxImportSource: "preact" } }) }); assert.equal(r.tsconfig.compilerOptions.jsxImportSource, undefined); assert.equal(r.tsconfig.compilerOptions.jsx, "react"); });
t("REG-R4-10 object literal then division still scanned", () => assert.equal(api(convert({ code: 'x = {} / Deno.cwd();' }), "Deno.cwd").length, 1));
t("jsxImportSource kept with react-jsx", () => assert.equal(convert({ denoJson: dj({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }) }).tsconfig.compilerOptions.jsxImportSource, "preact"));

t("R5-01 alias path checks", () => {
  const go = (spec) => convert({ denoJson: dj({ imports: { "x/": "./src/" } }), code: `import a from "${spec}";` }).findings[0].fix;
  for (const bad of ["x/node_modules/a.ts", "x/nested/node_modules/a.ts", "x/NODE_MODULES/a.ts", "x/../a.ts"]) { assert.match(go(bad), /Rewrite this import manually/, bad); assert.doesNotMatch(go(bad), /#x\//, bad); }
  assert.match(go("x/a.ts"), /Change the specifier to "#x\/a\.ts"/);
});

// ── TS / output
t(".tsx import → no native-stripping claim", () => { const r = convert({ code: 'import App from "./App.tsx";' }); const f = r.findings[0]; assert.match(f.fix, /does not support \.tsx/); assert.ok(r.notes.some(n => /JSX\/\.tsx is not supported/.test(n.text))); });
t("tsconfig has strict TS options", () => { const c = convert({ code: "Deno.cwd();" }).tsconfig.compilerOptions; assert.equal(c.verbatimModuleSyntax, true); assert.equal(c.erasableSyntaxOnly, true); assert.equal(c.module, "NodeNext"); });
t("devDependencies always include types and typescript", () => { const r = convert({ denoJson: "{}" }); assert.ok(r.packageJson.devDependencies["@types/node"] && r.packageJson.devDependencies.typescript); assert.equal(r.packageJson.scripts.typecheck, "tsc --noEmit"); });
t("scoped package name preserved, private default", () => { const r = convert({ denoJson: dj({ name: "@me/tool" }) }); assert.equal(r.packageJson.name, "@me/tool"); assert.equal(r.packageJson.private, true); });
t("exports are not rewritten to .js", () => { const r = convert({ denoJson: dj({ exports: "./mod.ts" }) }); assert.equal(r.packageJson.exports, "./mod.ts"); });
t("HTML attack string is data only", () => { const r = convert({ code: '<img src=x onerror=alert(1)>\nDeno.cwd(); // </script><script>alert(1)</script>' }); assert.equal(r.ok, true); assert.equal(api(r, "Deno.cwd").length, 1); });
t("oversized input rejected", () => assert.equal(convert({ code: "x".repeat(500_001) }).ok, false));
t("lex keeps length", () => { const s = 'a "b" /*c*/ `d${e}f`'; assert.equal(lex(s).blanked.length, s.length); });
t("classify esm.sh", () => { const c = classify("https://esm.sh/preact@10.0.0/hooks"); assert.deepEqual([c.name, c.version, c.sub], ["preact", "10.0.0", "hooks"]); });

console.log(`ALL OK (${n} tests)`);
