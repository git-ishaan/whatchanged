#!/usr/bin/env bash
# Runs the commands documented in README.md and docs/guide.md against the real npm registry.
# CI runs this so documented behavior can't silently break.
set -euo pipefail
cd "$(dirname "$0")/.."

bin="$PWD/dist/src/bin.js"
whatchanged() { node "$bin" "$@"; }
expect_exit() {
  local want=$1
  shift
  set +e
  "$@"
  local got=$?
  set -e
  if [ "$got" -ne "$want" ]; then
    echo "expected exit $want, got $got: $*" >&2
    exit 1
  fi
}
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export WHATCHANGED_CACHE="$work/cache"

whatchanged --help > /dev/null
whatchanged --version

# A patch release with no new capabilities: exit 0. Its new publisher is listed as info.
expect_exit 0 whatchanged zod@3.23.8..3.24.1 --fresh-hours 0
# The event-stream takeover release names a publisher who wasn't a maintainer of the version before.
whatchanged event-stream@3.3.4..3.3.5 --fresh-hours 0 | grep -q "published by right9ctrl, who wasn't a maintainer of 3.3.4"
# A release that shipped new capabilities (axios 1.0.0 published its build scripts): exit 1.
expect_exit 1 whatchanged axios@0.27.2..1.0.0 --plain
# Only fail on high risk; info and review still print.
expect_exit 1 whatchanged axios@0.27.2..1.0.0 --fail-on high --quiet
expect_exit 0 whatchanged axios@0.27.2..1.0.0 --fail-on never --quiet
# The version before, and latest against the one before it.
whatchanged ms@2.1.3 --quiet
whatchanged left-pad --quiet
# Machine-readable and Markdown output.
whatchanged zod@3.23.8..3.24.1 --json --fresh-hours 0 | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); if (r.packages[0].verdict !== "no-new-capabilities") process.exit(1)'
whatchanged esbuild@0.24.0..0.24.2 --markdown > /dev/null
expect_exit 1 whatchanged axios@0.27.2..1.0.0 --sarif > "$work/axios.sarif"
node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (s.version !== "2.1.0" || s.runs[0].results.length === 0) process.exit(1)' "$work/axios.sarif"

# Compare published files with the source repository (uses GITHUB_TOKEN when CI sets it).
whatchanged debug@4.3.7..4.4.0 --source --quiet
# A policy that allows a capability: the axios update still lists it, but rated info.
printf 'allow:\n  axios: [process, fs-write, env, url]\n' > "$work/policy.yml"
expect_exit 0 whatchanged axios@0.27.2..1.0.0 --config "$work/policy.yml" --quiet

# Lockfile mode, on a throwaway repository with a real npm lockfile change.
repo="$work/repo"
mkdir -p "$repo"
cp test/fixtures/lockfiles/npm/before.package-lock.json "$repo/package-lock.json"
(
  cd "$repo"
  git init -q -b main
  git config user.email ci@example.com
  git config user.name ci
  git add -A && git commit -qm base
  git switch -qc deps
  cp "$OLDPWD/test/fixtures/lockfiles/npm/after.package-lock.json" package-lock.json
  git commit -qam "bump deps"
  whatchanged --lockfile-diff main..deps
  whatchanged --lockfile-diff main..deps --lockfile package-lock.json --markdown > /dev/null
  whatchanged --lockfile-diff main..deps --sarif > /dev/null
  whatchanged --lockfile-diff main..deps --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); if (!r.packages.every((p) => Array.isArray(p.via))) process.exit(1)'
  git switch -q main
  cp "$OLDPWD/test/fixtures/lockfiles/npm/after.package-lock.json" package-lock.json
  whatchanged --lockfile-diff main.. --quiet
)

# Usage errors exit 2.
expect_exit 2 whatchanged
expect_exit 2 whatchanged zod@3.23.8..9.9.9
echo "examples: ok"
