# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-08

Published on npm as `whatchanged-cli` (npm refused `whatchanged` as too similar to `what-changed`). The command is `whatchanged`.

### Added

- `whatchanged name@old..new`, `name@version` and `name`: compare two published npm versions by what their code can do (network, file writes, processes, environment reads, dynamic code, native code, install scripts, obfuscation signals and new URLs), with file and line.
- Risk levels (info, review, high) and verdicts (no new capabilities, new capabilities, incomplete).
- Provenance status for both versions; losing provenance is rated high.
- `--lockfile-diff base..head` for package-lock.json (v1–v3), npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock (Yarn 1 and 2+) and bun.lock.
- `--json` (with a published schema), `--markdown`, `--plain`, `--quiet`, `--fail-on`, `--registry`, `--no-cache`.
- GitHub Action that keeps one pull request comment up to date.
- `.whatchanged.yml` policy: capabilities each package is allowed to have; read from the base ref in lockfile mode.
- `--source`: compares published files with the GitHub repository at the version's `gitHead` and flags new files that aren't in the source.
- Action: `deps:no-new-capabilities` label, `source` input, findings link to the exact line on unpkg.
- Publisher signal: the npm account that published the new version, noted when it wasn't a maintainer of the old version or when publishing moved off trusted publishing; maintainers added or removed are listed. Info only.
- A new minified file is rated high only when it's an entry point (main, exports, bin or an install script's file); a side bundle such as a browser build is review.
- Dependency path (lockfile mode): the chain of packages that pulls in each transitive update, for every supported lockfile.
- Fresh release flag: versions published less than `--fresh-hours` ago (default 24) are rated review. Action input `fresh-hours`.
- Entry-point diff: changes to `main`, `bin`, `exports` and the file each install script runs, including a changed install file under the same command.
- `--sarif`: SARIF 2.1.0 for code scanning; in lockfile mode each result points at the lockfile line of the update.
- Safe in-memory tarball reading with integrity checks, path-traversal rejection and size limits. Package code is never run.

[0.1.0]: https://github.com/git-ishaan/whatchanged/releases/tag/v0.1.0
