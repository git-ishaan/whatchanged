import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PackageRange } from "../compare.js";
import type { Skipped } from "../model.js";
import { compareVersions } from "../registry.js";
import { dependencyPaths } from "./graph.js";
import { type Installed, LockfileError, lockfileKind, parseLockfile } from "./parse.js";

export interface LockfileChanges {
  lockfiles: string[];
  ranges: PackageRange[];
  skipped: Skipped[];
}

/**
 * Every package whose installed versions differ between two git refs, across all lockfiles that changed.
 * `refs` is "base..head"; an empty head ("main..") means the working tree.
 */
export function lockfileChanges(cwd: string, refs: string, only?: string): LockfileChanges {
  const [base, head] = splitRefs(refs);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const changed = only
    ? [only]
    : git(root, ["diff", "--name-only", "-z", base, ...(head ? [head] : []), "--"])
        .split("\0")
        .filter((p) => p !== "" && (lockfileKind(p) !== undefined || p.endsWith("bun.lockb")));
  const skipped: Skipped[] = [];
  for (const path of changed) if (path.endsWith("bun.lockb")) skipped.push({ name: path, reason: "binary bun.lockb isn't readable; run `bun install --save-text-lockfile` to switch to bun.lock" });

  const byKey = new Map<string, PackageRange>();
  for (const path of changed) {
    if (path.endsWith("bun.lockb")) continue;
    const kind = lockfileKind(path);
    if (!kind) throw new LockfileError(`${path} isn't a lockfile whatchanged reads (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock, bun.lock).`);
    const before = readAt(root, base, path);
    const after = head ? readAt(root, head, path) : readWorkingTree(root, path);
    if (after === undefined) continue; // lockfile deleted
    const pkgPath = path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/package.json` : "package.json";
    const via = dependencyPaths(kind, after, kind === "yarn" ? (head ? readAt(root, head, pkgPath) : readWorkingTree(root, pkgPath)) : undefined);
    const ranges = changedRanges(before === undefined ? new Map() : parseLockfile(kind, before, path), parseLockfile(kind, after, path));
    for (const r of ranges) {
      const line = lockfileLine(after, r.name, r.to);
      const chain = via(r.name, r.to);
      byKey.set(`${r.name}@${r.from}..${r.to}`, { ...r, lockfile: line === undefined ? { file: path } : { file: path, line }, ...(chain ? { via: chain } : {}) });
    }
  }
  const ranges = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.to, b.to));
  return { lockfiles: changed, ranges, skipped };
}

/** For each newly installed version: compare with the closest earlier version that was installed before, or treat it as new. */
export function changedRanges(before: Installed, after: Installed): PackageRange[] {
  const out: PackageRange[] = [];
  for (const [name, versions] of after) {
    const old = [...(before.get(name) ?? [])].sort(compareVersions);
    for (const version of versions) {
      if (old.includes(version)) continue;
      const lower = old.filter((v) => compareVersions(v, version) < 0);
      out.push({ name, from: lower.at(-1) ?? old.at(-1) ?? null, to: version });
    }
  }
  return out;
}

/**
 * The line that records name@version. First the package's own entry: "name@1.2.3" or "name@npm:1.2.3" (pnpm, Yarn,
 * bun), or the "version" line under "node_modules/name" (npm). Failing that, any line with the version within three
 * lines of one naming the package. ponytail: a text search, not a position from the parsers; enough to put a SARIF
 * alert on the changed line.
 */
export function lockfileLine(text: string, name: string, version: string): number | undefined {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const v = `${esc(version)}(?:[^\\w.+-]|$)`;
  const own = new RegExp(`(?:^|["'/\\s])${esc(name)}@(?:npm:)?${v}`);
  const npmKey = new RegExp(`"(?:[^"]*/)?node_modules/${esc(name)}"\\s*:`);
  const named = new RegExp(`(?:^|["'/\\s])${esc(name)}(?:["'@:]|$)`);
  const versioned = new RegExp(`(?:^|[^\\w.+-])${v}`);
  const lines = text.split("\n");
  let keyAt = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    if (own.test(l)) return i + 1;
    if (npmKey.test(l)) keyAt = i;
    else if (i - keyAt <= 3 && /"version"\s*:/.test(l) && versioned.test(l)) return i + 1;
  }
  let nameAt = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    if (named.test(l)) nameAt = i;
    if (i - nameAt <= 3 && versioned.test(l)) return i + 1;
  }
  return undefined;
}

function splitRefs(refs: string): [string, string] {
  const parts = refs.split("..");
  if (parts.length !== 2 || !parts[0]) throw new LockfileError(`--lockfile-diff takes base..head, for example main..HEAD (got "${refs}").`);
  return [parts[0], parts[1] ?? ""];
}

function readAt(root: string, ref: string, path: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return undefined; // the file doesn't exist at that ref
  }
}

function readWorkingTree(root: string, path: string): string | undefined {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return undefined;
  }
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
    if (/not a git repository/.test(stderr)) throw new LockfileError("--lockfile-diff needs a git repository. Run it inside one, or compare packages directly: whatchanged name@old..new");
    if (/unknown revision|bad revision|ambiguous argument/.test(stderr)) throw new LockfileError(`git doesn't know one of the refs in "${args.join(" ")}". In CI, check out with fetch-depth: 0.`);
    throw new LockfileError(`git ${args[0]} failed: ${stderr || (err as Error).message}`);
  }
}
