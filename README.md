# deno2node — Deno → Node migration checker

**Use it in your browser:** https://bsw1223good.github.io/deno2node/

Moving a Deno project to Node.js? Paste your `deno.json` and a source file and get:

- a draft **`package.json`** — `npm:`, `jsr:` and `esm.sh` imports become dependencies; `tasks` are listed for you to convert by hand, with a warning that Node has no permission sandbox
- a draft **`tsconfig.json`** for `NodeNext`
- a **line-by-line list** of the `Deno.*` APIs, `jsr:`/`npm:`/URL imports and `@std/*` modules this checker recognizes, with a suggested Node replacement and a warning where there is no drop-in equivalent

Your input is processed in the page and is not sent to any server.

## What it covers

- File system: `Deno.readTextFile`, `writeTextFile`, `readDir`, `stat`, `mkdir`, `remove`, `makeTempDir`, …
- Process and env: `Deno.env.*`, `Deno.args`, `Deno.exit`, `Deno.cwd`, `Deno.build.os/arch`, `import.meta.main`
- Servers and subprocesses: `Deno.serve`, `Deno.Command`, `Deno.connect/listen`
- Things with **no direct equivalent** are flagged: `Deno.openKv`, `Deno.cron`, `Deno.permissions`
- `@std/*` modules → built-in `node:` modules or common npm packages
- JSR packages → `npx jsr add` (npm-compatible `@jsr/scope__name`)

## Limits

This is a pattern-based checker, not a compiler:

- it does not resolve scopes (a local variable named `Deno` is still reported) and only knows the APIs in its table;
- `deno.json` tasks are listed for manual conversion, never rewritten;
- the drafted `package.json` has not been installed or run — check versions, run `npm install`, `npm run typecheck` and your tests.

The output is a starting point, not a guarantee.

## Use as a library

```js
import { convert } from "./core.js";
const { packageJson, tsconfig, findings, notes } = convert({ denoJson, code });
```

Run the tests with `node test.mjs`.

## Feedback

Wrong mapping or missing API? [Open an issue](https://github.com/bsw1223good/deno2node/issues).
Want a CLI that scans a whole repository? 👍 [issue #1](https://github.com/bsw1223good/deno2node/issues/1).

MIT License.
