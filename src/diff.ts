import type { Capability, Change, EntryChange, Fact, PackageDiff, Provenance, Risk, Signal, Unscanned, VersionScan } from "./model.js";
import { maxRisk } from "./model.js";

/** Risk of a capability the package didn't have at all before. */
const NEW_CAPABILITY_RISK: Record<Capability, Risk> = {
  "install-script": "high",
  process: "high",
  obfuscation: "high",
  network: "review",
  "fs-write": "review",
  "dynamic-code": "review",
  native: "review",
  env: "info",
  url: "info",
};

const MAX_LOCATIONS = 10;

export interface DiffInput {
  name: string;
  from: { version: string; scan: VersionScan; provenance: Provenance } | null;
  to: { version: string; scan: VersionScan; provenance: Provenance };
  fileCounts: { added: number; removed: number };
  /** Capabilities the policy allows for this package. */
  allowed?: ReadonlySet<Capability>;
  /** Publisher, maintainer and release-age signals (SF1, SF2); their risk counts toward the package's. */
  signals?: Signal[];
}

/** What the new version can do that the old one couldn't (and the reverse), with a risk level for each. */
export function diffVersions(input: DiffInput): PackageDiff {
  const oldFacts = withMinifiedSignal(input.from?.scan ?? null, input.from?.scan.facts ?? []);
  const newFacts = withMinifiedSignal(input.from?.scan ?? null, input.to.scan.facts, input.to.scan);
  const before = group(oldFacts);
  const after = group(newFacts);
  const oldCapabilities = new Set(oldFacts.map((f) => f.capability));
  const newCapabilities = new Set(newFacts.map((f) => f.capability));

  const added: Change[] = [];
  for (const [key, facts] of after) {
    if (before.has(key)) continue;
    const first = facts[0] as Fact;
    const isNew = !oldCapabilities.has(first.capability);
    added.push(change(first, facts, isNew, riskOf(first, isNew)));
  }
  const removed: Change[] = [];
  for (const [key, facts] of before) {
    if (after.has(key)) continue;
    const first = facts[0] as Fact;
    removed.push(change(first, facts, !newCapabilities.has(first.capability), "info"));
  }

  // Reading the whole environment and gaining network access in the same update is the exfiltration shape.
  const ALL_ENV = "process.env (all keys)";
  const gainsNetwork = added.some((c) => c.capability === "network" && c.newCapability);
  const gainsAllEnv = added.some((c) => c.capability === "env" && c.detail === ALL_ENV);
  for (const c of added) {
    if (gainsNetwork && gainsAllEnv && (c.capability === "network" || c.detail === ALL_ENV)) c.risk = "high";
    else if (c.detail === ALL_ENV && c.risk === "info") c.risk = "review";
  }
  // A new minified file runs on import or install only when it's an entry point (main, exports, bin, an install
  // script's file): then it's high. A side bundle, such as a browser build in dist/, runs only if something loads it.
  const entryFiles = new Set(Object.values(input.to.scan.entries).flatMap((e) => (e.target ? [e.target, `${e.target}.js`, `${e.target}/index.js`] : [])));
  for (const c of added) {
    if (c.capability === "obfuscation" && c.detail.startsWith(MINIFIED) && c.risk === "high" && !entryFiles.has(c.where[0]?.file ?? "")) c.risk = "review";
  }
  for (const c of added) {
    if (input.allowed?.has(c.capability)) {
      c.risk = "info";
      c.allowed = true;
    }
  }

  const oldUnscanned = new Set((input.from?.scan.unscanned ?? []).map((u) => u.file));
  const newlyUnscanned: Unscanned[] = input.to.scan.unscanned.filter((u) => !oldUnscanned.has(u.file));
  const lostProvenance = input.from?.provenance.attested === true && !input.to.provenance.attested;

  added.sort(byRiskThenName);
  removed.sort(byRiskThenName);
  const risks: Risk[] = added.map((c) => c.risk);
  if (lostProvenance) risks.push("high");
  if (newlyUnscanned.length > 0) risks.push("review");
  const signals = input.signals ?? [];
  risks.push(...signals.map((s) => s.risk));

  // The verdict counts what needs a look (review or high). Info items, such as a new docs URL, are listed but don't flip it.
  const gained = added.some((c) => c.risk !== "info");
  return {
    name: input.name,
    from: input.from?.version ?? null,
    to: input.to.version,
    verdict: gained ? "new-capabilities" : input.to.scan.unscanned.length > 0 ? "incomplete" : "no-new-capabilities",
    risk: maxRisk(risks),
    added,
    removed,
    provenance: { from: input.from?.provenance ?? null, to: input.to.provenance },
    unscanned: input.to.scan.unscanned,
    files: { from: input.from?.scan.files ?? 0, to: input.to.scan.files, ...input.fileCounts },
    signals,
    entryPoints: input.from ? entryChanges(input.from.scan.entries, input.to.scan.entries) : [],
  };
}

/** SF3: entry points added, removed or pointed at another file, and install scripts whose file changed. Rated info. */
export function entryChanges(before: VersionScan["entries"], after: VersionScan["entries"]): EntryChange[] {
  const out: EntryChange[] = [];
  for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[entry];
    const b = after[entry];
    const from = a ? a.target : null;
    const to = b ? b.target : null;
    if (a && b && from === to) {
      if (a.hash !== b.hash) out.push({ entry, from, to, contentChanged: true });
    } else out.push({ entry, from, to });
  }
  return out.sort((x, y) => x.entry.localeCompare(y.entry));
}

function riskOf(fact: Fact, isNewCapability: boolean): Risk {
  if (isNewCapability) return NEW_CAPABILITY_RISK[fact.capability];
  // A changed install command runs new code on every install; a new blob in an already-obfuscated package still deserves a look.
  if (fact.capability === "install-script") return "high";
  if (fact.capability === "obfuscation") return "review";
  return "info";
}

const MINIFIED = "new minified file ";

/** A minified file appearing in a package that shipped none before is an obfuscation signal. */
function withMinifiedSignal(old: VersionScan | null, facts: Fact[], current?: VersionScan): Fact[] {
  if (!current || !old || old.minified.length > 0) return facts;
  return [...facts, ...current.minified.map((file): Fact => ({ capability: "obfuscation", detail: `${MINIFIED}${file}`, file, line: 1 }))];
}

function group(facts: readonly Fact[]): Map<string, Fact[]> {
  const out = new Map<string, Fact[]>();
  for (const f of facts) {
    const key = `${f.capability}\0${f.detail}`;
    const list = out.get(key);
    if (list) list.push(f);
    else out.set(key, [f]);
  }
  return out;
}

function change(first: Fact, facts: Fact[], newCapability: boolean, risk: Risk): Change {
  const where = facts.slice(0, MAX_LOCATIONS).map((f) => ({ file: f.file, line: f.line }));
  const c: Change = { capability: first.capability, detail: first.detail, risk, newCapability, where };
  if (first.sample !== undefined) c.sample = first.sample;
  return c;
}

const RISK_RANK: Record<Risk, number> = { high: 0, review: 1, info: 2 };
const byRiskThenName = (a: Change, b: Change) => RISK_RANK[a.risk] - RISK_RANK[b.risk] || a.capability.localeCompare(b.capability) || a.detail.localeCompare(b.detail);
