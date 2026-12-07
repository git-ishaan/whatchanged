# Decisions

One line each: decision — reason — date.

- Require Node 22.18+, not the PRD's 20+ — `@babel/parser` 8 requires it, and Node 20 is end-of-life; same choice as fixslop — 2026-10-31
- Parse with `@babel/parser` (8.x) with `errorRecovery`, not acorn-loose or oxc — pure JavaScript (no native or WASM build for `npx`), handles JS, TS and JSX, already proven in fixslop; Phase 0 parsed every file in 20 popular packages, minified bundles included — 2026-10-31
- Read tarballs in memory with a small built-in tar reader instead of extracting to a temp folder or adding the `tar` package — nothing is ever written to disk, so no archive path can escape a folder; traversal is still rejected (A4) and gzip output is capped with zlib's `maxOutputLength` — 2026-10-31
- Use the registry's per-version manifest (`/<name>/<version>`, ~5 KB), and the abbreviated packument only to find "the version before" — the full packument is 16 MB for `typescript` — 2026-10-31
- Verify every tarball against the manifest's sha512 integrity (sha1 shasum only when no sha512 is published) and refuse to scan on mismatch; cache by that hash — PRD constraint; a cached file is re-verified on read — 2026-10-31
- Compare facts per package by (capability, detail), not per file — files move and get renamed between versions; a capability only counts as new if the old version had it nowhere — 2026-10-31
- Two levels of "new": a capability the package didn't have at all (risk by capability) vs. a new use of one it had (info, except install-script changes = high and new obfuscation = review) — keeps refactors and new env keys from drowning the real signal — 2026-10-31
- Verdict = "new capabilities" only when something is at review or high; info items are still listed — a new docs URL or `NODE_ENV` read isn't worth blocking a merge; precision target is about missed capabilities, not noise — 2026-10-31
- Verdict "incomplete" when a file can't be parsed — a missed capability could hide in it, so "no new capabilities" can't be promised — 2026-10-31
- Whole-environment read + new network access in the same update → both high — the exfiltration shape from the PRD's own example; network alone stays review — 2026-10-31
- Install scripts = `preinstall`, `install`, `postinstall`, plus npm's implicit `node-gyp rebuild` when `binding.gyp` exists — those are what npm runs for registry installs; `prepare` only runs for git installs — 2026-10-31
- `Function("return this")` is not reported as dynamic code — it's the standard pre-`globalThis` lookup in lodash, core-js and many bundles — 2026-10-31
- Strings get scanned for URLs; comments and Markdown don't — a URL in a comment or README can't be called; placeholder hosts (localhost, example.com, w3.org namespaces, json-schema.org) are ignored — 2026-10-31
- Identifier bindings (`fs`, `env`) are tracked per file without scopes — a shadowed name can only add a fact, never hide one; distinctive fs write methods (`writeFileSync`, `createWriteStream`, …) count on any object because bundles lose the `fs` binding — 2026-10-31
- Code deeper than Babel can parse is reported as unscanned ("incomplete"), not retried — the limit is about 5,000 nested levels on macOS and lower on Windows (smaller thread stack; CI showed it on Node 22); Phase 0 found no real package that deep; parsing in a worker with `resourceLimits.stackSizeMb` is the upgrade path — 2026-10-31
- Lockfiles: read the version at each git ref with `git show`, all changed lockfiles in the diff (monorepos), registry packages only — git, file, link, workspace and patched entries have no registry tarball to compare; binary `bun.lockb` is listed as skipped with the fix — 2026-10-31
- A newly added package is compared against nothing, so all its capabilities are new — a new transitive dependency with an install script is exactly what reviewers miss — 2026-10-31
- A package that couldn't be compared (registry error, bad tarball) counts as "review" for the exit code — it wasn't checked, so it can't pass silently — 2026-10-31
- The Action defaults to `fail-on: high` and the CLI to `--fail-on review` — locally you want to see anything worth a look; in CI, blocking merges should be reserved for high risk — 2026-10-31
- Link findings to `app.unpkg.com/<pkg>@<version>/files/<path>#L<line>` — it's the one package viewer that anchors lines; npmjs.com's code tab has no line links — 2026-10-31
- Policy (`.whatchanged.yml`) allows capabilities per package; allowed changes stay listed, marked `allowed`, rated info — hiding them would make the report lie about what changed — 2026-10-31
- In lockfile mode the policy is read from the base ref with `git show`, never the working tree — otherwise a pull request could add a policy that allows everything and approve itself — 2026-10-31
- Unknown policy keys and capability names are errors (exit 2) — a typo like `netwrok` would otherwise silently allow nothing and look like a broken tool — 2026-10-31
- Label `deps:no-new-capabilities` only when every update is clean and nothing was skipped; removed otherwise — the label means "safe to merge on capabilities", so a skipped package must not earn it — 2026-10-31
- F10 compares the new version's published code files with the GitHub tree at `gitHead` (one API call, file names only), honoring `repository.directory` — downloading whole repositories would be slow and heavy for monorepos — 2026-10-31
- F10 counts only when at least half of the published code files are in the source; otherwise the package "publishes build output" and isn't flagged — a dist/ package would flag every file, which is noise, not signal — 2026-10-31
- F10 rates review only files that are both missing from the source and new in this version — a file that was always build output isn't news; a new unsourced file is the publish-time injection shape — 2026-10-31
- `--source` is opt-in on the CLI (it calls GitHub, 60 unauthenticated requests an hour) and on by default in the Action (the workflow token lifts the limit) — 2026-10-31
- F12 (PyPI, crates.io) not built — it needs Python and Rust parsers (new dependencies or a different scanner), effectively a second project; owner approval needed — 2026-10-31
- SF1 reads `_npmUser` and `maintainers` from the per-version manifest whatchanged already fetches; a publisher is review only when they weren't a maintainer of the old version, or when trusted publishing gave way to an account — teams hand releases between maintainers all the time, so any change would be noise — 2026-12-08
- SF2 takes the publish time from the manifest's `_npmOperationalInternal.tmp` upload record (npm writes the millisecond time into it) and falls back to the full packument's `time` map only for registries without it — the packument is 4 MB for zod and 31 MB for next, too heavy to fetch per package — 2026-12-08
- SF2 default is 72 hours (npm's unpublish window) and rates review, not high — a fresh release is a reason to wait, not evidence; `--fresh-hours 0` turns it off — 2026-12-08
- SF3 entry-point changes are info; an install script's file is hashed so a changed file under the same command shows up — main/exports refactors are routine, and the code in those files is already rated by capability — 2026-12-08
- SF5 SARIF carries only review and high items; in lockfile mode results point at the lockfile line found by a text search near the package name — code scanning needs a location in the repository, and info items would flood the alert list — 2026-12-08
- A package with no new capabilities is marked ⚠️ when anything else is review or high (publisher, fresh release, new unsourced files), not only on lost provenance — 2026-12-08
