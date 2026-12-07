/** What a package's code is able to do. Each fact found in the code belongs to one capability. */
export const CAPABILITIES = ["network", "fs-write", "process", "env", "dynamic-code", "native", "install-script", "obfuscation", "url"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const CAPABILITY_LABELS: Record<Capability, string> = {
  network: "network",
  "fs-write": "file write",
  process: "process",
  env: "env read",
  "dynamic-code": "dynamic code",
  native: "native code",
  "install-script": "install script",
  obfuscation: "obfuscation",
  url: "new URL",
};

export type Risk = "info" | "review" | "high";
export const RISK_ORDER: Record<Risk, number> = { info: 0, review: 1, high: 2 };

/** One thing the code can do, at one place. `detail` names it precisely ("child_process.exec", "process.env (all keys)"). */
export interface Fact {
  capability: Capability;
  detail: string;
  file: string;
  line: number;
  /** An example of the matched text, for URLs: the full URL whose host is `detail`. */
  sample?: string;
}

/** A file that couldn't be parsed. It is reported, never silently skipped, so a missed capability can't hide in it. */
export interface Unscanned {
  file: string;
  reason: string;
}

export interface VersionScan {
  facts: Fact[];
  unscanned: Unscanned[];
  files: number;
  /** Files that look minified (very long lines). Used to spot a minified file appearing in a package that had none. */
  minified: string[];
  /** SF3: entry points from package.json ("main", "bin.<name>", "exports[\".\"].import", "postinstall") and the file each names. */
  entries: Record<string, Entry>;
}

export interface Entry {
  /** The target path, normalized (no leading "./"); null for a blocked exports subpath. */
  target: string | null;
  /** For install scripts only: a hash of the file the script runs, to see when its code changes under the same command. */
  hash?: string;
}

/** SF3: an entry point that was added, removed or retargeted, or an install script whose file changed. */
export interface EntryChange {
  entry: string;
  from: string | null;
  to: string | null;
  /** Same install script and file, new contents. */
  contentChanged?: boolean;
}

/** SF1 and SF2: package-level signals that aren't in the code. */
export interface Signal {
  kind: "publisher" | "maintainers" | "fresh-release";
  risk: Risk;
  message: string;
}

export interface Provenance {
  /** True when the registry lists an npm provenance attestation for this version. */
  attested: boolean;
}

/** A capability fact that is new (or gone) in the update, with every place it appears. */
export interface Change {
  capability: Capability;
  detail: string;
  risk: Risk;
  /** True when the package had no fact of this capability at all before: a new kind of power, not a new use of one it had. */
  newCapability: boolean;
  where: { file: string; line: number }[];
  sample?: string;
  /** The policy (.whatchanged.yml) allows this capability for this package, so it's rated info. */
  allowed?: boolean;
}

/** F10: the new version's published files compared with its repository at the commit it was published from. */
export interface SourceCheck {
  /** compared: files matched one by one; built: the package publishes build output; unavailable: no commit, not on GitHub, or GitHub unreachable. */
  status: "compared" | "built" | "unavailable";
  reason?: string;
  /** owner/name@commit */
  repo?: string;
  /** Published code files that aren't in the repository. */
  missing: string[];
  /** The missing files that are also new in this version: the ones worth a look. */
  newMissing?: string[];
}

export type Verdict = "no-new-capabilities" | "new-capabilities" | "incomplete";

export interface PackageDiff {
  name: string;
  from: string | null;
  to: string;
  /** "incomplete": a file in the new version couldn't be scanned, so "no new capabilities" can't be promised. */
  verdict: Verdict;
  risk: Risk | null;
  added: Change[];
  removed: Change[];
  provenance: { from: Provenance | null; to: Provenance };
  unscanned: Unscanned[];
  files: { from: number; to: number; added: number; removed: number };
  /** Present with --source. */
  source?: SourceCheck;
  /** npm accounts that published each version ("GitHub Actions" for trusted publishing), when the registry says. */
  publisher?: { from: string | null; to: string | null };
  /** When the new version was published (ISO 8601), when the registry says. */
  published?: string;
  signals: Signal[];
  entryPoints: EntryChange[];
  /** Lockfile mode (SF4): the chain of packages that pulls this one in, starting at a direct dependency; [] when it is one. */
  via?: string[];
}

export interface Skipped {
  name: string;
  reason: string;
}

export interface Report {
  version: string;
  packages: PackageDiff[];
  skipped: Skipped[];
}

export const maxRisk = (risks: Iterable<Risk>): Risk | null => {
  let best: Risk | null = null;
  for (const r of risks) if (best === null || RISK_ORDER[r] > RISK_ORDER[best]) best = r;
  return best;
};
