# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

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
- Safe in-memory tarball reading with integrity checks, path-traversal rejection and size limits. Package code is never run.
