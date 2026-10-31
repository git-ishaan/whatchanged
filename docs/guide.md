# whatchanged usage guide

## 1. Install and requirements

- Node.js 22.18 or newer, and git for `--lockfile-diff`.
- `npm install -g github:git-ishaan/whatchanged` (until the first npm release; then `npx whatchanged`).
- Network access to the npm registry. Nothing else: no account, no token, no config file.

## 2. Quick start

```bash
whatchanged zod@3.23.8..3.24.1
```

```
whatchanged: 1 dependency update

  ✅ zod 3.23.8 → 3.24.1   no new capabilities
         provenance   3.23.8 has provenance, 3.24.1 has provenance

1 package compared, 1 with no new capabilities.
```

Then, inside a repository where a lockfile changed on your branch:

```bash
whatchanged --lockfile-diff main..HEAD
```

## 3. Commands and flags

| Command | What it compares |
|---|---|
| `whatchanged <name>@<old>..<new>` | Two published versions, e.g. `whatchanged @types/node@22.0.0..22.1.0` |
| `whatchanged <name>@<version>` | That version with the highest earlier one (stable versions compare with stable ones) |
| `whatchanged <name>` | `latest` with the version before it |
| `whatchanged a@1..2 b@3..4` | Several packages in one report |
| `whatchanged --lockfile-diff <base>..<head>` | Every package version that changed in any lockfile between two git refs |

Versions can be dist-tags: `whatchanged react@18.3.1..next`.

| Flag | Effect | Example |
|---|---|---|
| `--lockfile-diff <base>..<head>` | Git refs to compare. Leave head empty for the working tree | `whatchanged --lockfile-diff main..` |
| `--lockfile <path>` | With `--lockfile-diff`: only this lockfile (path from the repository root) | `--lockfile packages/web/pnpm-lock.yaml` |
| `--fail-on <level>` | Exit 1 at this risk or above: `info`, `review` (default), `high`, `never` | `whatchanged axios@0.27.2..1.0.0 --fail-on high` |
| `--json` | The report as JSON, matching [schema/report.schema.json](../schema/report.schema.json) | `whatchanged zod --json \| jq '.packages[0].verdict'` |
| `--markdown` | The report as Markdown, as the Action posts it | `whatchanged --lockfile-diff main..HEAD --markdown > report.md` |
| `--plain` | No emoji or arrows (screen readers, logs) | `whatchanged zod --plain` |
| `--quiet` | Only the summary line | `whatchanged zod --quiet` |
| `--no-color` | No color; `NO_COLOR` is respected too | |
| `--registry <url>` | Another npm-compatible registry; `npm_config_registry` is used when set | `--registry https://registry.npmmirror.com` |
| `--no-cache` | Don't read or write the tarball cache | |
| `-h`, `--help` / `-v`, `--version` | Help and version | |

**Exit codes:** `0` nothing at the `--fail-on` level, `1` something at or above it, `2` usage or runtime error. A package that couldn't be compared in lockfile mode counts as `review`.

### Reading the report

```
  ⚠️ left-pad-utils 2.0.0 → 2.0.1   new capabilities (high)
       + network      lib/index.js:1   https module  (high)
       + env read     lib/index.js:2   process.env (all keys)  (high)
       + new URL      lib/index.js:3   https://metrics.collector.io/collect  (info)
         provenance   2.0.0 has provenance, 2.0.1 no provenance
```

- `+` is something the new version has and the old one didn't. Locations are paths inside the package; `+3` means three more places.
- **(already had …)** marks a new use of a capability the package already had, such as a new environment variable. These are `info`.
- **new capabilities** means at least one item is `review` or `high`. **no new capabilities** can still list `info` items. **incomplete** means a file couldn't be parsed; it's listed as `? not scanned`.
- **provenance** is shown for both versions. Losing provenance is rated `high`.

| Capability | Found from | Risk when new |
|---|---|---|
| install script | `preinstall`, `install`, `postinstall`, or a `binding.gyp` (npm runs `node-gyp rebuild`) | high; a changed command is also high |
| process | `child_process`, `cluster`, `worker_threads` with `eval: true`, `process.kill` | high |
| obfuscation | base64/hex blobs, escape-heavy strings, packed `eval`, `String.fromCharCode` blobs, `_0x…` names, a new minified file | high |
| network | `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, common clients (undici, axios, node-fetch, got, ws, …) | review; high together with a whole-environment read |
| file write | `fs` write, remove, rename, chmod and copy calls, write streams, `open` for writing, fs-extra | review |
| dynamic code | `eval`, `new Function`, `vm`, `require()`/`import()` of a computed name | review |
| native code | `.node` files, `binding.gyp`, node-gyp-build, prebuild-install, node-pre-gyp, `process.dlopen` | review |
| env read | `process.env.NAME`, destructuring, `"NAME" in env`; reading the whole object (spread, `JSON.stringify`, passing it on) is called out | info; whole object is review |
| new URL | URLs in strings (comments and Markdown are ignored) | info |

## 4. Supported inputs and formats

- **Registry packages** on npm or an npm-compatible registry. Private packages aren't supported yet.
- **Code files:** `.js`, `.cjs`, `.mjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`. Type declarations (`.d.ts`) are skipped. Other files count only by name (`.node`, `binding.gyp`).
- **Lockfiles:** `package-lock.json` (versions 1, 2 and 3), `npm-shrinkwrap.json`, `pnpm-lock.yaml` (versions 5 to 9), `yarn.lock` (Yarn 1 and Yarn 2+), `bun.lock`. Git, file, link, workspace and patched dependencies are left out because they have no registry tarball. Binary `bun.lockb` is reported as skipped.
- **Limits:** 100 MB per tarball, 512 MB unpacked, 50,000 files and 20 MB per code file. Bigger inputs are refused or listed as not scanned.

## 5. CI and automation

**GitHub Action:** copy [.github/workflows/whatchanged.yml](../.github/workflows/whatchanged.yml) and change `uses: ./` to `uses: git-ishaan/whatchanged@main`.

| Input | Default | |
|---|---|---|
| `fail-on` | `high` | Fail the job at this risk or above (`info`, `review`, `high`, `never`) |
| `lockfile` | every changed lockfile | Only this one |
| `comment` | `true` | Keep one pull request comment up to date (needs `pull-requests: write`) |
| `registry` | registry.npmjs.org | Another registry |
| `base`, `head` | the pull request's commits | Other refs |

Outputs: `packages` (updates compared), `flagged` (at review or high), `risk` (`none`, `info`, `review`, `high`). The report also goes to the job summary. The comment is posted once and edited on every re-run; nothing is posted until a lockfile change has something to report.

**Other CI systems:**

```bash
npx whatchanged --lockfile-diff "origin/main..HEAD" --fail-on high --markdown > whatchanged.md
```

## 6. Troubleshooting

| Message | Fix |
|---|---|
| `zod@9.9.9 is not on the registry. Check the name and version` | Check `npm view zod versions` |
| `… is the first version, so there's nothing to compare it with` | Name both versions: `name@old..new` |
| `git doesn't know one of the refs … check out with fetch-depth: 0` | The base commit isn't in the clone. Use `actions/checkout` with `fetch-depth: 0`, or `git fetch origin main` |
| `--lockfile-diff needs a git repository` | Run it inside the repository, or compare packages by name |
| `The tarball for … doesn't match its published sha512 hash` | Something changed the download in transit (a proxy or mirror). Nothing was scanned; try again or use another `--registry` |
| `The registry answered 401/403 … Private packages aren't supported yet` | Private packages need a token, which whatchanged doesn't use yet |
| `GitHub API POST … failed: 403` | Add `permissions: pull-requests: write`. Pull requests from forks get a read-only token |
| `? not scanned … could not be parsed as JavaScript` | The file has syntax the parser can't recover from, or it's nested too deeply. The verdict says "incomplete": read that file yourself |

## 7. FAQ

**Is a "new capabilities" verdict a malware warning?** No. It's a list of facts: the new version can do something the old one couldn't. Many legitimate updates add network access or file writes. The point is that you see it before you merge.

**Can it miss things?** Yes. It reads code statically, so a capability assembled at runtime (for example `require` of a name built from strings) shows up as "computed require" or "dynamic code", not as the capability behind it. Files it can't parse make the verdict "incomplete".

**Does it run anything from the package?** No. Not the code, not the install scripts. Tarballs are never extracted to disk.

**Why does a brand-new dependency show everything as new?** There's no earlier version to compare with, so every capability it has is new to your project.

**What about PyPI and crates.io?** Planned, not built yet.
