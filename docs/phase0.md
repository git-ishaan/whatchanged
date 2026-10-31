# Phase 0 spike: capability scan on 20 known packages

Run on 2026-10-31 against the latest version of each package on registry.npmjs.org, Node 26, Apple M4 Pro. Each result was checked by hand against the package's source; where a result was surprising, the matched line was printed and read.

| Package | Capabilities found | Hand check |
|---|---|---|
| left-pad 1.3.0 | none | ✅ string padding only |
| ms 2.1.3 | none | ✅ |
| chalk 6.0.1 | env (FORCE_COLOR, TERM, CI variables, …) | ✅ bundled supports-color. **First run found nothing**: it reads `env` after `const {env} = process`. Fixed by following env aliases and `"KEY" in env` |
| axios 1.21.0 | network (http, https, http2, XMLHttpRequest), env (proxy variables) | ✅ |
| node-fetch 3.3.2 | network (http, https, net, fetch) | ✅ |
| esbuild 0.28.2 | postinstall `node install.js`, child_process, https and fetch (binary download fallback), fs writes, env | ✅ install.js downloads and writes the platform binary |
| sharp 0.35.5 | child_process, native (17 `@img/sharp-*.node` loads), env | ✅ no install script any more (checked package.json) |
| bcrypt 6.0.0 | native (binding.gyp, prebuilds, node-gyp-build), `install: node-gyp-build` | ✅ |
| dotenv 18.0.9 | env (all keys), child_process, process.kill | ✅ the bundled CLI in dist/index.cjs (line printed and read) |
| debug 4.4.3 | env (DEBUG, all keys) | ✅ |
| rimraf 6.1.3 | fs writes (rmSync, chmodSync, mkdirSync, renameSync, …) | ✅ **First run found nothing**: rimraf re-exports fs functions by name. Fixed: importing, re-exporting or destructuring an fs write function counts |
| execa 10.2.1 | child_process, process.kill, fs writes, env | ✅ |
| cross-spawn 7.0.6 | child_process, env | ✅ |
| ws 8.22.1 | network (http, https, net, tls), env | ✅ |
| zod 4.6.7 | vm module, vm.runInNewContext | ✅ zod publishes its test files (`src/v4/classic/tests/*.test.ts`), which import `node:vm` |
| lodash 4.18.1 | new Function | ✅ `_.template` |
| core-js 3.51.0 | postinstall, fs.writeFileSync, env, new Function | ✅ postinstall.js writes its banner state file |
| nodemon 3.1.14 | child_process, computed require, env | ✅ |
| uuid 14.0.3 | none | ✅ crypto only |
| puppeteer 25.16.0 | postinstall `node install.mjs`, env | ✅ the browser download lives in a dependency |

**Assumptions from the PRD:**

- *Tolerant parsing works on minified and bundled code:* confirmed. Zero unparsed files across all 20 packages, including the minified bundles in axios, dotenv, lodash and zod. Babel overflows its own stack on expressions nested deeper than about 5,000 levels on macOS (less on Windows, where threads get a smaller stack); none of these packages comes close. Such files are reported as unscanned.
- *`gitHead` is present for enough packages to make F10 useful:* 18 of 20 have it (bcrypt and core-js don't), so F10 is viable.

**Speed** (cold cache, both tarballs downloaded): median 1.7 s per package diff across 10 popular pairs, against a PRD target under 3 s. The large ones: typescript 5.6.3..5.7.2 takes 2.9 s warm (9 MB compiler file) and next 15.0.3..15.0.4 takes 9.4 s warm (6,790 files, 62 MB of JavaScript per version). Cold runs of those two are limited by download speed (about 60 MB of tarballs).
