# Contributing to whatchanged

Thanks for helping. Small, focused pull requests are easiest to review. Missed capabilities and false alarms are especially valuable: include the package, both versions and what you expected.

## Setup

Requires Node.js 22.18 or newer and git.

```bash
git clone https://github.com/git-ishaan/whatchanged.git
cd whatchanged
npm install                 # installs and builds
npm test                    # builds, then runs the test suite (no network)
bash scripts/examples.sh    # runs every documented command against the real npm registry
```

## Project layout

```
src/registry.ts      manifests, version lists, tarball download, integrity check, cache
src/tar.ts           in-memory tar reader with traversal and size limits
src/scan/js.ts       capability facts from one JavaScript or TypeScript file (Babel AST)
src/scan/index.ts    facts for a whole version: code files, package.json, native files
src/diff.ts          old facts vs new facts → added and removed changes, risk levels, verdict
src/compare.ts       version specs and the fetch → read → scan → diff pipeline
src/lockfile/        lockfile parsers (npm, pnpm, yarn, bun) and git ref comparison
src/render.ts        terminal and Markdown output
src/cli.ts           flags, concurrency, exit codes
action/              GitHub Action
test/                tests, a fake npm registry, a tar writer and fixture packages and lockfiles
```

## Adding a capability signal

1. Add the detection to `src/scan/js.ts` (or `src/scan/index.ts` for files and `package.json`). Give the fact a `detail` that's stable across versions: it's the comparison key.
2. Add a seeded case to `test/fixtures/packages.ts` (`SEEDED`). If it could fire on ordinary code, add a benign pair to `BENIGN` too.
3. If it needs its own risk level, change `src/diff.ts` and add a test in `test/capabilities.test.ts`.
4. Document it in the capability table in `docs/guide.md`, and add a line to `docs/decisions.md` for any judgment call.

## Rules

- Never execute package code, not even in tests: the A5 test checks this.
- Neutral wording: describe what the code can do, never accuse a maintainer.
- New dependencies need a reason in the pull request description.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat: detect dns lookups`).
