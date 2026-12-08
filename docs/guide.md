# whatchanged usage guide

## 1. Install and requirements

- Node.js 22.18 or newer, and git for `--lockfile-diff`.
- `npm install -g whatchanged-cli` (the command is `whatchanged`), or run it once with `npx whatchanged-cli`.
- Network access to the npm registry. Nothing else: no account, no token, no config file.

## 2. Quick start

```bash
whatchanged zod@3.23.8..3.24.1
```

```
whatchanged: 1 dependency update

  ✅ zod 3.23.8 → 3.24.1   no new capabilities
         provenance   3.23.8 has provenance, 3.24.1 has provenance
         publisher    published by colinhacks, who wasn't a maintainer of 3.23.8; built with provenance
         maintainers  maintainers added colinhacks; removed colinmcd94, vriad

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
| `--sarif` | SARIF 2.1.0 for GitHub code scanning and other dashboards. Only `review` and `high` items become results. In lockfile mode each result points at the lockfile line of the update | `whatchanged --lockfile-diff main..HEAD --sarif > whatchanged.sarif` |
| `--fresh-hours <n>` | Flag a version published less than `n` hours ago (`review`). Default 24: most malicious releases are reported and pulled within hours. `0` turns it off | `whatchanged zod --fresh-hours 24` |
| `--plain` | No emoji or arrows (screen readers, logs) | `whatchanged zod --plain` |
| `--quiet` | Only the summary line | `whatchanged zod --quiet` |
| `--no-color` | No color; `NO_COLOR` is respected too | |
| `--source` | Also compare the new version's published files with its GitHub repository at `gitHead` (uses `GITHUB_TOKEN` if set; 60 requests an hour without) | `whatchanged debug@4.3.7..4.4.0 --source` |
| `--config <path>` | Policy file. Default: `.whatchanged.yml` in the current folder; with `--lockfile-diff`, as committed at the base ref | `--config ci/whatchanged.yml` |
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
- **source** (with `--source`) says whether every published code file is in the repository at the commit the version was published from. A file that's both new in this version and missing from the source is rated `review`: code added at publish time. Packages that publish build output (most files missing) are reported as not comparable rather than flagged.
- **pulled in by** (lockfile mode) names the chain of packages that brings in a transitive update, starting at your direct dependency: `express > body-parser`. Direct dependencies show none. Every supported lockfile works; Yarn 1 also reads the `package.json` next to the lockfile, since its lockfile doesn't say which dependencies are direct.
- **publisher** (npm only) names the account that published the new version when it differs from the old one, says when that account wasn't a maintainer of the old version or when publishing moved off trusted publishing, and notes provenance. **maintainers** lists maintainers added or removed. Both are `info`: projects hand releases to new maintainers all the time, so they never flag an update on their own. The risky cases are rated elsewhere: leaving trusted publishing loses provenance (`high`), and a takeover that ships code shows up as new capabilities.
- **released** says the new version is younger than `--fresh-hours` (default 24 hours): `review`, a reason to wait a day rather than evidence of anything. The time comes from the version's manifest on registry.npmjs.org; other registries are asked for the full package metadata, and an unknown time isn't flagged.
- **entry points** lists changes to what runs when the package is imported, executed or installed: `main`, `bin.<command>`, `exports["<path>"].<condition>` and the file an install script runs (`postinstall` … `changed` when the command is the same but the file's code changed). These are `info`; the capabilities in those files are rated as usual.
- A package with **no new capabilities** can still be marked ⚠️ when a release-age, provenance or source item is `review` or `high`; the verdict line says which.
- **(allowed by policy)** marks a change to a capability your `.whatchanged.yml` allows for that package. It's rated `info`.

### Policy file

```yaml
# .whatchanged.yml
allow:
  undici: [network]                                   # exact name
  "@img/*": [native]                                  # every package in a scope
  "*": [url]                                          # every package
  esbuild: [install-script, network, process, fs-write]
```

Capabilities: `network`, `fs-write`, `process`, `env`, `dynamic-code`, `native`, `install-script`, `obfuscation`, `url`. Unknown keys or capabilities are an error (exit 2), so a typo can't silently allow nothing. With `--lockfile-diff` the policy is read from the base ref, so a pull request that adds or edits `.whatchanged.yml` can't loosen its own check; the change applies after it's merged.

| Capability | Found from | Risk when new |
|---|---|---|
| install script | `preinstall`, `install`, `postinstall`, or a `binding.gyp` (npm runs `node-gyp rebuild`) | high; a changed command is also high |
| process | `child_process`, `cluster`, `worker_threads` with `eval: true`, `process.kill` | high |
| obfuscation | base64/hex blobs, escape-heavy strings, packed `eval`, `String.fromCharCode` blobs, `_0x…` names, a new minified file | high; a new minified file that isn't an entry point (a browser bundle in `dist/`) is review |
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
| `label` | `deps:no-new-capabilities` | Added when every update has no new capabilities, removed when one does. Empty to turn it off |
| `source` | `true` | Compare published files with each package's GitHub repository (uses the workflow token) |
| `registry` | registry.npmjs.org | Another registry |
| `fresh-hours` | `24` | Flag versions published less than this many hours ago (`review`); `0` turns it off |
| `base`, `head` | the pull request's commits | Other refs |

Outputs: `packages` (updates compared), `flagged` (at review or high), `risk` (`none`, `info`, `review`, `high`). The report also goes to the job summary. The comment is posted once and edited on every re-run; nothing is posted until a lockfile change has something to report. Each finding links to its line in the published file on unpkg.

**Dependabot and Renovate:** the workflow above works on their pull requests because it only uses `pull_request` and the workflow token; set `permissions: pull-requests: write` explicitly, since Dependabot runs get a read-only token otherwise.

**GitHub code scanning (SARIF):** upload the review and high items as code scanning alerts on the lockfile lines they come from.

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - run: npx whatchanged-cli --lockfile-diff "origin/${{ github.base_ref }}..HEAD" --sarif > whatchanged.sarif || [ $? -eq 1 ]
  - uses: github/codeql-action/upload-sarif@v4
    with:
      sarif_file: whatchanged.sarif
```

Outside lockfile mode, results point at the package file on unpkg or the version's npm page, which code scanning can't place in your repository.

**Other CI systems:**

```bash
npx whatchanged-cli --lockfile-diff "origin/main..HEAD" --fail-on high --markdown > whatchanged.md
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
| `"netwrok" in allow.undici (.whatchanged.yml) isn't a capability` | Fix the name; the message lists the valid ones |
| `source  not compared (GitHub API rate limit reached; set GITHUB_TOKEN to raise it)` | Set `GITHUB_TOKEN` (any token works for public repositories) |
| `source  not compared (… published code files are build output …)` | The package publishes compiled files, so they can't be matched to the source one by one. Nothing is wrong |
| `GitHub API POST … failed: 403` | Add `permissions: pull-requests: write`. Pull requests from forks get a read-only token |
| `? not scanned … could not be parsed as JavaScript` | The file has syntax the parser can't recover from, or it's nested too deeply. The verdict says "incomplete": read that file yourself |

## 7. FAQ

**Is a "new capabilities" verdict a malware warning?** No. It's a list of facts: the new version can do something the old one couldn't. Many legitimate updates add network access or file writes. The point is that you see it before you merge.

**Can it miss things?** Yes. It reads code statically, so a capability assembled at runtime (for example `require` of a name built from strings) shows up as "computed require" or "dynamic code", not as the capability behind it. Files it can't parse make the verdict "incomplete".

**Does it run anything from the package?** No. Not the code, not the install scripts. Tarballs are never extracted to disk.

**Why does a brand-new dependency show everything as new?** There's no earlier version to compare with, so every capability it has is new to your project.

**My policy change didn't apply on the pull request that adds it. Why?** In lockfile mode the policy is read from the base branch, so a pull request can't approve its own new capabilities. It applies once merged.

**What about PyPI and crates.io?** Planned, not built yet.
