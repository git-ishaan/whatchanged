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
- Safe in-memory tarball reading with integrity checks, path-traversal rejection and size limits. Package code is never run.
