import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Comparer, type PackageRange, parseRange } from "./compare.js";
import { lockfileChanges } from "./lockfile/diff.js";
import { LockfileError } from "./lockfile/parse.js";
import { type PackageDiff, type Report, type Risk, RISK_ORDER, type Skipped } from "./model.js";
import { DEFAULT_REGISTRY, defaultCacheDir, Registry, RegistryError } from "./registry.js";
import { renderMarkdown, renderText, summary } from "./render.js";
import { type Location, toSarif } from "./sarif.js";
import { allowedFor, localPolicy, type Policy, PolicyError, policyAt, readPolicyFile } from "./policy.js";
import { TarError } from "./tar.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `whatchanged: what a dependency update can now do that it couldn't before

Usage
  whatchanged <name>@<old>..<new>     compare two published versions
  whatchanged <name>@<version>        compare a version with the one before it
  whatchanged <name>                  compare latest with the version before it
  whatchanged --lockfile-diff <base>..<head>
                                      compare every package a lockfile change updates

Options
  --lockfile-diff <base>..<head>  git refs; leave head empty (main..) for the working tree
  --lockfile <path>               with --lockfile-diff: only this lockfile
  --fail-on <level>               exit 1 at this risk or above: info, review (default), high, never
  --json                          machine-readable report (schema/report.schema.json)
  --markdown                      report as Markdown, as posted on pull requests
  --sarif                         SARIF 2.1.0 for code scanning (review and high items only)
  --plain                         no emoji or arrows
  --quiet                         print only the summary line
  --no-color                      no colors (NO_COLOR is respected too)
  --registry <url>                npm registry (default ${DEFAULT_REGISTRY})
  --no-cache                      don't read or write the tarball cache
  --source                        also compare published files with the GitHub repository at the
                                  commit each version was published from (uses GITHUB_TOKEN if set)
  --fresh-hours <n>               flag versions published less than n hours ago (default 24; 0 turns it off)
  --config <path>                 policy file (default .whatchanged.yml; in lockfile mode, as committed at <base>)
  -h, --help                      show this help
  -v, --version                   show the version

Exit codes: 0 nothing at --fail-on level, 1 something at or above it, 2 usage or runtime error.
Package code is never run or installed: tarballs are read in memory and parsed.`;

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  fetch?: typeof fetch;
}

const FAIL_LEVELS = ["info", "review", "high", "never"] as const;
type FailOn = (typeof FAIL_LEVELS)[number];
const CONCURRENCY = 6;
/** Most malicious releases are reported and pulled within hours; a day's wait covers them without flagging every update for days. */
const DEFAULT_FRESH_HOURS = 24;

export async function main(argv: string[], io: CliIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "lockfile-diff": { type: "string" },
        lockfile: { type: "string" },
        "fail-on": { type: "string", default: "review" },
        json: { type: "boolean", default: false },
        markdown: { type: "boolean", default: false },
        sarif: { type: "boolean", default: false },
        "fresh-hours": { type: "string", default: String(DEFAULT_FRESH_HOURS) },
        plain: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
        registry: { type: "string" },
        "no-cache": { type: "boolean", default: false },
        config: { type: "string" },
        source: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun whatchanged --help for usage.`);
    return 2;
  }
  const v = args.values;
  if (v.help) return io.stdout(HELP), 0;
  if (v.version) return io.stdout(VERSION), 0;
  const failOn = v["fail-on"] as FailOn;
  if (!FAIL_LEVELS.includes(failOn)) return usage(io, `--fail-on must be one of ${FAIL_LEVELS.join(", ")}.`);
  if ([v.json, v.markdown, v.sarif].filter(Boolean).length > 1) return usage(io, "Use only one of --json, --markdown and --sarif.");
  const freshHours = Number(v["fresh-hours"]);
  if (!/^\d+(?:\.\d+)?$/.test(v["fresh-hours"] as string) || !Number.isFinite(freshHours)) return usage(io, "--fresh-hours takes a number of hours, for example 24 (0 turns it off).");
  if (v.lockfile && !v["lockfile-diff"]) return usage(io, "--lockfile only works with --lockfile-diff.");
  if (!v["lockfile-diff"] && args.positionals.length === 0) return usage(io, "Name a package to compare, for example: whatchanged zod@3.23.8..3.24.1");
  if (v["lockfile-diff"] && args.positionals.length > 0) return usage(io, "Use either package names or --lockfile-diff, not both.");

  const registryUrl = v.registry ?? io.env.npm_config_registry ?? DEFAULT_REGISTRY;
  const registry = new Registry({ registry: registryUrl, cacheDir: v["no-cache"] ? null : defaultCacheDir(), ...(io.fetch ? { fetch: io.fetch } : {}) });
  const comparer = new Comparer(registry, undefined, v.source ? { api: io.env.GITHUB_API_URL ?? "https://api.github.com", ...(io.env.GITHUB_TOKEN ? { token: io.env.GITHUB_TOKEN } : {}), ...(io.fetch ? { fetch: io.fetch } : {}) } : undefined, freshHours);
  const progress = io.isTTY && !v.json && !v.markdown && !v.sarif && !v.quiet ? (s: string) => io.stderr(s) : () => {};

  let ranges: PackageRange[];
  let policy: Policy | undefined;
  const skipped: Skipped[] = [];
  try {
    // In lockfile mode the policy comes from the base ref, so a pull request can't loosen its own check.
    if (v.config) policy = readPolicyFile(v.config);
    else if (v["lockfile-diff"]) policy = policyAt(io.cwd, v["lockfile-diff"].split("..")[0] ?? "");
    else policy = localPolicy(io.cwd);
    if (v["lockfile-diff"]) {
      const changes = lockfileChanges(io.cwd, v["lockfile-diff"], v.lockfile);
      ranges = changes.ranges;
      skipped.push(...changes.skipped);
      if (changes.lockfiles.length === 0) progress(`No lockfile changed between ${v["lockfile-diff"]}.`);
      else progress(`${changes.lockfiles.join(", ")}: ${ranges.length} package version${ranges.length === 1 ? "" : "s"} changed.`);
    } else {
      ranges = args.positionals.map(parseRange);
    }
  } catch (err) {
    return fail(io, err);
  }

  const packages: PackageDiff[] = [];
  const queue = [...ranges.entries()];
  const results: (PackageDiff | undefined)[] = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [i, range] = next;
      progress(`Comparing ${range.name} ${range.from ?? ""}${range.from === null ? "(new)" : ""}..${range.to}`);
      try {
        results[i] = await comparer.compare(range, allowedFor(policy, range.name));
      } catch (err) {
        if (!(err instanceof RegistryError || err instanceof TarError)) throw err;
        skipped.push({ name: `${range.name}@${range.to}`, reason: err.message });
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
  } catch (err) {
    return fail(io, err);
  }
  for (const r of results) if (r) packages.push(r);

  // A single package that couldn't be compared is an error, not an empty report.
  if (!v["lockfile-diff"] && packages.length === 0 && skipped.length > 0) {
    io.stderr(skipped.map((s) => s.reason).join("\n"));
    return 2;
  }

  const report: Report = { version: VERSION, packages, skipped };
  const color = io.isTTY && !v["no-color"] && !("NO_COLOR" in io.env) && !v.plain;
  const locations = new Map<string, Location>(ranges.flatMap((r) => (r.lockfile ? [[`${r.name}@${r.to}`, r.lockfile] as const] : [])));
  if (v.json) io.stdout(JSON.stringify(report, null, 2));
  else if (v.sarif) io.stdout(JSON.stringify(toSarif(report, (name, to) => locations.get(`${name}@${to}`)), null, 2));
  else if (v.markdown) io.stdout(renderMarkdown(report));
  else if (v.quiet) io.stdout(summary(report));
  else io.stdout(renderText(report, { color, plain: v.plain }));

  if (failOn === "never") return 0;
  // A skipped package wasn't checked, so it counts as needing review.
  const risks: Risk[] = [...packages.flatMap((p) => (p.risk ? [p.risk] : [])), ...skipped.map((): Risk => "review")];
  return risks.some((r) => RISK_ORDER[r] >= RISK_ORDER[failOn]) ? 1 : 0;
}

function usage(io: CliIo, message: string): number {
  io.stderr(`${message}\nRun whatchanged --help for usage.`);
  return 2;
}

function fail(io: CliIo, err: unknown): number {
  if (err instanceof RegistryError || err instanceof LockfileError || err instanceof TarError || err instanceof PolicyError) {
    io.stderr(err.message);
    return 2;
  }
  throw err;
}
