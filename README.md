# whatchanged

**See what a dependency update can now do that it couldn't before:** new network access, file writes, processes, environment reads, dynamic code, obfuscation and install scripts, read from the published code of both versions.

```
$ npx whatchanged-cli axios@0.27.2..1.0.0

whatchanged: 1 dependency update

  ⚠️ axios 0.27.2 → 1.0.0   new capabilities (high)
       + process      bin/ssl_hotfix.js:1     child_process  (high)
       + file write   gulpfile.js:10          fs.emptyDir  (review)
       + file write   gulpfile.js:31 +2       fs.writeFile  (review)
       + env read     karma.conf.cjs:23 +14   13 new: Browsers, GITHUB_ACTIONS, SAUCE_ACCESS_KEY, SAUCE_ANDROID, … (already had env read)  (info)
       + new URL      gulpfile.js:36 +1       https://api.github.com/repos/  (info)
       + new URL      gulpfile.js:59          https://github.com/  (info)
         provenance   0.27.2 no provenance, 1.0.0 no provenance
       - 2 capabilities removed (details in --json)

1 package compared, 0 with no new capabilities, 1 to review.
```

<sub>Real output. axios 1.0.0 accidentally published its build scripts and test config; whatchanged shows exactly that.</sub>

```bash
npm install -g whatchanged-cli   # Node 22.18+; the command is whatchanged. Or run it once: npx whatchanged-cli
```

## What it shows you

- **New capabilities, with file and line:** network, file writes, child processes, environment reads (whole-environment reads called out), `eval`/`new Function`/`vm`, native addons and install scripts.
- **Obfuscation signals:** base64 and hex blobs, escape-heavy strings, packed `eval`, `String.fromCharCode` blobs, obfuscator-style names, and a minified file appearing in a package that had none.
- **New hosts:** URLs the code contains that the old version didn't.
- **Provenance:** whether each version has an npm provenance attestation, and whether the update lost it.
- **Published files that aren't in the source** (`--source`): code added at publish time, compared with the GitHub repository at the commit the version was published from.
- **Who published it:** the npm account behind the new version, noted when it wasn't a maintainer of the old one or when publishing moved off trusted publishing, plus maintainers added or removed.
- **Why it's in your tree:** for a transitive update, the chain that pulls it in (`express > body-parser`).
- **Fresh releases:** versions published less than 24 hours ago (`--fresh-hours`), the window in which most malicious releases get reported and pulled.
- **Entry-point changes:** `main`, `bin`, `exports` and the file an install script runs, including a postinstall file whose code changed under the same command.
- **SARIF output** (`--sarif`) for GitHub code scanning, with each alert on the lockfile line of the update.
- **Every package in a lockfile change**, on the pull request, in one comment that stays up to date, with a `deps:no-new-capabilities` label when nothing is new.

Each item gets a risk level (`info`, `review` or `high`) and each package a verdict: **no new capabilities**, **new capabilities** or **incomplete** (a file couldn't be parsed, so nothing is promised).

## Privacy and safety

- **Package code is never run or installed.** Tarballs are read in memory and parsed; install scripts are reported, never executed. The test suite checks this with a package whose import and install script have side effects.
- Every tarball is checked against the registry's published sha512 hash before it's read.
- The only network requests go to the npm registry (or the one you name with `--registry`), plus GitHub's API with `--source` (it reads public repository file lists, with `GITHUB_TOKEN` if set). No telemetry. The Action also talks to your repository's GitHub API to post its comment and label.
- Tarballs are cached by hash in `~/.cache/whatchanged` (`WHATCHANGED_CACHE` to move it, `--no-cache` to skip it).

## Supported inputs

| Input | Command |
|---|---|
| Two published versions | `whatchanged zod@3.23.8..3.24.1` |
| A version and the one before it | `whatchanged zod@3.24.1` |
| Latest and the one before it | `whatchanged zod` |
| A lockfile change between git refs | `whatchanged --lockfile-diff main..HEAD` |

Lockfiles: `package-lock.json` (v1–v3), `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock` (Yarn 1 and 2+) and `bun.lock`. Code: `.js`, `.cjs`, `.mjs`, `.jsx`, `.ts`, `.tsx` (type declarations are skipped). Registry: npm and npm-compatible registries for public packages.

## In pull requests

```yaml
# .github/workflows/whatchanged.yml
name: whatchanged
on:
  pull_request:
    paths: ["**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock"]
permissions:
  contents: read
  pull-requests: write
jobs:
  whatchanged:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: git-ishaan/whatchanged@main
```

It works on any pull request that changes a lockfile, including Dependabot and Renovate ones. Each finding links to the exact line in the published file. Inputs: `fail-on` (default `high`), `label` (default `deps:no-new-capabilities`), `source` (default `true`), `fresh-hours` (default `24`), `lockfile`, `comment`, `registry`, `base`, `head`. Outputs: `packages`, `flagged`, `risk`.

## Configuration

Expected capabilities go in `.whatchanged.yml`. Changes to an allowed capability are still listed, marked "allowed by policy", but they're rated info and don't flip the verdict:

```yaml
allow:
  undici: [network]
  esbuild: [install-script, network, process, fs-write]
  "@img/*": [native]
```

In lockfile mode (and so in the Action) the policy is read as committed on the base branch, so a pull request can't loosen its own check.

Flags: `--fail-on info|review|high|never` (default `review`), `--source`, `--config <path>`, `--json`, `--markdown`, `--plain`, `--quiet`, `--no-color`, `--registry <url>`, `--no-cache`. Every flag is in the [usage guide](docs/guide.md).

## How it works

1. Fetch both versions' manifests and tarballs from the registry, check them against their integrity hashes, and read them in memory.
2. Parse every code file with Babel (tolerant mode, so minified bundles work too) and collect capability facts: what each file imports and calls, which strings it holds, and what `package.json` runs at install time.
3. Compare the facts of the two versions per package, not per file, so moved or renamed files don't count. Each new fact gets a risk level; whole-environment reads together with new network access are rated high.

Design decisions are in [docs/decisions.md](docs/decisions.md); the Phase 0 check against 20 popular packages is in [docs/phase0.md](docs/phase0.md).

## Compared with alternatives

| Tool | What it does | What whatchanged adds |
|---|---|---|
| [npm diff](https://docs.npmjs.com/cli/commands/npm-diff) | Raw text diff of two versions | A short list of new capabilities instead of thousands of changed lines |
| [pkdiff](https://www.npmjs.com/package/pkdiff), [npmdiff](https://npmjs.com/package/npmdiff) | Version diff viewers | Same: they show text, not capabilities |
| [npm-script-lens](https://github.com/Booyaka101/npm-script-lens) | Install-script analysis | Runtime code too, not only install time |
| [airlock](https://pkg.go.dev/github.com/smakarim/airlock), [packsec](https://github.com/SRIYANK/packsec) | Lockfile and install guards | A capability diff of the code itself |
| Socket, Snyk, npm audit | Vulnerability and malware databases, package scores | A local, factual diff of this exact update; no account, nothing uploaded. whatchanged is not a vulnerability database. |

From each project's own description; corrections welcome.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Missed capabilities and false alarms are the most useful reports: open an issue with the package and the two versions.

MIT licensed.
