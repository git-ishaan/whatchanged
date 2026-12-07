import { CAPABILITY_LABELS, type Change, type EntryChange, type PackageDiff, type Report, type Risk, type Signal } from "./model.js";

export interface TextOptions {
  color: boolean;
  /** No emoji or arrows, for screen readers and CI logs. */
  plain: boolean;
}

const RISK_COLOR: Record<Risk, string> = { high: "\x1b[31m", review: "\x1b[33m", info: "\x1b[2m" };

export function renderText(report: Report, opts: TextOptions): string {
  const paint = (code: string, s: string) => (opts.color ? `${code}${s}\x1b[0m` : s);
  const bold = (s: string) => paint("\x1b[1m", s);
  const arrow = opts.plain ? "->" : "→";
  const lines: string[] = [];
  const n = report.packages.length;
  lines.push(bold(`whatchanged: ${n} dependency update${n === 1 ? "" : "s"}`), "");

  const nameWidth = Math.max(0, ...report.packages.map((p) => `${p.name} ${p.from ?? "(new)"} ${arrow} ${p.to}`.length));
  for (const p of report.packages) {
    const title = `${p.name} ${p.from ?? "(new)"} ${arrow} ${p.to}`.padEnd(nameWidth);
    lines.push(`  ${marker(p, opts.plain)} ${bold(title)}   ${verdictText(p)}`);
    const rows: [string, string, string, string, Risk | undefined][] = [];
    for (const c of rowsFor(p.added)) rows.push(["+", CAPABILITY_LABELS[c.capability], where(c), describe(c), c.risk]);
    for (const u of p.unscanned) rows.push(["?", "not scanned", u.file, u.reason, "review"]);
    const labelWidth = Math.max(12, ...rows.map((r) => r[1].length));
    const whereWidth = Math.max(0, ...rows.map((r) => r[2].length));
    for (const [sign, label, at, what, risk] of rows) {
      const tail = risk ? `  ${paint(RISK_COLOR[risk], `(${risk})`)}` : "";
      lines.push(`       ${sign} ${label.padEnd(labelWidth)} ${at.padEnd(whereWidth)}   ${what}${tail}`);
    }
    if (p.via?.length) lines.push(`         ${"pulled in by".padEnd(labelWidth)} ${p.via.join(" > ")}`);
    lines.push(`         ${"provenance".padEnd(labelWidth)} ${provenanceText(p)}`);
    if (p.source) {
      const risk = p.source.newMissing?.length ? `  ${paint(RISK_COLOR.review, "(review)")}` : "";
      lines.push(`         ${"source".padEnd(labelWidth)} ${sourceText(p)}${risk}`);
    }
    for (const sig of p.signals) lines.push(`         ${SIGNAL_LABELS[sig.kind].padEnd(labelWidth)} ${sig.message}${sig.risk === "info" ? "" : `  ${paint(RISK_COLOR[sig.risk], `(${sig.risk})`)}`}`);
    if (p.entryPoints.length > 0) lines.push(`         ${"entry points".padEnd(labelWidth)} ${entryText(p.entryPoints, arrow)}`);
    if (p.removed.length > 0) lines.push(paint("\x1b[2m", `       - ${p.removed.length} capabilit${p.removed.length === 1 ? "y" : "ies"} removed (details in --json)`));
  }
  for (const s of report.skipped) lines.push(`  ${opts.plain ? "skip" : "–"} ${s.name}: ${s.reason}`);
  lines.push("", summary(report));
  return lines.join("\n");
}

export function renderMarkdown(report: Report): string {
  const n = report.packages.length;
  const out: string[] = [`### whatchanged: ${n} dependency update${n === 1 ? "" : "s"}`, "", summary(report), ""];
  const flagged = report.packages.filter(needsAttention);
  const quiet = report.packages.filter((p) => !flagged.includes(p));
  for (const p of flagged) {
    out.push(`${marker(p, false)} **${escape(p.name)}** ${p.from ?? "(new)"} → ${p.to}: ${verdictText(p)}`, "");
    if (p.added.length > 0 || p.unscanned.length > 0) {
      out.push("| | Capability | What | Where | Risk |", "|---|---|---|---|---|");
      for (const c of rowsFor(p.added)) {
        const at = c.where[0];
        const link = at ? `[\`${code(at.file)}:${at.line}\`](${fileUrl(p, at.file, at.line)})${c.where.length > 1 ? ` +${c.where.length - 1}` : ""}` : "";
        out.push(`| + | ${CAPABILITY_LABELS[c.capability]} | ${escape(describe(c))} | ${link} | ${c.risk} |`);
      }
      for (const u of p.unscanned) out.push(`| ? | not scanned | ${escape(u.reason)} | \`${code(u.file)}\` | review |`);
      out.push("");
    }
    if (p.via?.length) out.push(`Pulled in by ${p.via.map((n) => `\`${code(n)}\``).join(" > ")}.`, "");
    out.push(`Provenance: ${provenanceText(p)}.`, "");
    if (p.source) out.push(`Source: ${sourceText(p)}.`, "");
    for (const sig of p.signals) out.push(`${SIGNAL_LABELS[sig.kind][0]?.toUpperCase()}${SIGNAL_LABELS[sig.kind].slice(1)}: ${escape(sig.message)}${sig.risk === "info" ? "" : ` (${sig.risk})`}.`, "");
    if (p.entryPoints.length > 0) out.push(`Entry points: ${escape(entryText(p.entryPoints, "→"))}.`, "");
  }
  if (quiet.length > 0) {
    const rows = quiet.map((p) => {
      const extra = [...(p.via?.length ? [`via ${escape(p.via.join(" > "))}`] : []), ...p.signals.map((sig) => escape(sig.message)), ...(p.entryPoints.length ? [`entry points ${escape(entryText(p.entryPoints, "→"))}`] : [])];
      return `- ✅ **${escape(p.name)}** ${p.from ?? "(new)"} → ${p.to}: ${verdictText(p)}${p.added.length ? ` (${p.added.length} info)` : ""}; provenance ${provenanceText(p)}${p.source ? `; source ${sourceText(p)}` : ""}${extra.map((e) => `; ${e}`).join("")}`;
    });
    if (flagged.length > 0 && quiet.length > 3) out.push(`<details><summary>${quiet.length} with no new capabilities</summary>`, "", ...rows, "", "</details>");
    else out.push(...rows);
    out.push("");
  }
  for (const s of report.skipped) out.push(`- Skipped **${escape(s.name)}**: ${escape(s.reason)}`);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function summary(report: Report): string {
  const n = report.packages.length;
  if (n === 0) return report.skipped.length > 0 ? `No package could be compared (${report.skipped.length} skipped).` : "No dependency changes.";
  const clean = report.packages.filter((p) => p.verdict === "no-new-capabilities").length;
  const review = report.packages.filter((p) => p.risk === "review" || p.risk === "high").length;
  const parts = [`${n} package${n === 1 ? "" : "s"} compared`, `${clean} with no new capabilities`];
  if (review > 0) parts.push(`${review} to review`);
  if (report.skipped.length > 0) parts.push(`${report.skipped.length} skipped`);
  return `${parts.join(", ")}.`;
}

const needsAttention = (p: PackageDiff) => p.verdict !== "no-new-capabilities" || p.risk === "review" || p.risk === "high";

function marker(p: PackageDiff, plain: boolean): string {
  const attention = needsAttention(p);
  if (plain) return attention ? (p.verdict === "incomplete" ? "[?]" : "[!]") : "[ok]";
  return attention ? (p.verdict === "incomplete" ? "❔" : "⚠️") : "✅";
}

function verdictText(p: PackageDiff): string {
  if (p.verdict === "new-capabilities") return `new capabilities (${p.risk})`;
  if (p.verdict === "incomplete") return "couldn't scan every file";
  if (p.risk !== "review" && p.risk !== "high") return "no new capabilities";
  const lostProvenance = p.provenance.from?.attested === true && !p.provenance.to.attested;
  const concerns = [
    ...(lostProvenance ? ["provenance was lost"] : []),
    ...p.signals.filter((sig) => sig.risk !== "info").map((sig) => sig.message),
    ...(p.source?.newMissing?.length ? ["new files aren't in the repository"] : []),
  ];
  return `no new capabilities, but ${concerns.join("; ") || "see below"} (${p.risk})`;
}

const SIGNAL_LABELS: Record<Signal["kind"], string> = { publisher: "publisher", maintainers: "maintainers", "fresh-release": "released" };

const MAX_ENTRIES = 3;

function entryText(changes: readonly EntryChange[], arrow: string): string {
  const one = (c: EntryChange) => {
    if (c.contentChanged) return `${c.entry} ${c.to} changed`;
    if (c.from === null) return `${c.entry} added (${c.to ?? "blocked"})`;
    if (c.to === null) return `${c.entry} removed (was ${c.from})`;
    return `${c.entry} ${c.from} ${arrow} ${c.to}`;
  };
  const shown = changes.slice(0, MAX_ENTRIES).map(one).join(", ");
  return changes.length > MAX_ENTRIES ? `${shown}, +${changes.length - MAX_ENTRIES} more (details in --json)` : shown;
}

function describe(c: Change): string {
  if (c.allowed) return `${c.capability === "url" ? (c.sample ?? c.detail) : c.detail} (allowed by policy)`;
  if (c.capability === "url") return c.sample ?? c.detail;
  if (c.newCapability) return c.detail;
  if (c.capability === "install-script") return `${c.detail} (changed)`;
  return `${c.detail} (already had ${CAPABILITY_LABELS[c.capability]})`;
}

const COLLAPSE_OVER = 3;

/**
 * Info-level additions to a capability the package already had (a new env key, another URL) are folded into one row
 * when there are more than three of them, so they don't bury the items that need a look.
 */
function rowsFor(changes: readonly Change[]): Change[] {
  const minor = new Map<string, Change[]>();
  for (const c of changes) if (c.risk === "info" && !c.newCapability && !c.allowed) minor.set(c.capability, [...(minor.get(c.capability) ?? []), c]);
  const out: Change[] = [];
  const folded = new Set<string>();
  for (const c of changes) {
    const group = minor.get(c.capability);
    if (!group || group.length <= COLLAPSE_OVER || !group.includes(c)) {
      out.push(c);
      continue;
    }
    if (folded.has(c.capability)) continue;
    folded.add(c.capability);
    const names = group.map((g) => (c.capability === "url" ? g.detail : g.detail.replace(/^process\.env\./, "")));
    const shown = names.slice(0, 4).join(", ");
    const { sample: _sample, ...rest } = c;
    out.push({ ...rest, detail: `${group.length} new: ${shown}${names.length > 4 ? ", …" : ""}`, where: group.flatMap((g) => g.where) });
  }
  return out;
}

function where(c: Change): string {
  const at = c.where[0];
  if (!at) return "";
  return `${at.file}:${at.line}${c.where.length > 1 ? ` +${c.where.length - 1}` : ""}`;
}

function sourceText(p: PackageDiff): string {
  const s = p.source;
  if (!s) return "";
  if (s.status !== "compared") return `not compared (${s.reason})`;
  if (s.missing.length === 0) return `every published code file is in ${s.repo}`;
  const list = (files: string[]) => files.slice(0, 3).join(", ") + (files.length > 3 ? `, +${files.length - 3} more` : "");
  if (s.newMissing?.length) return `${s.newMissing.length} new published file${s.newMissing.length === 1 ? "" : "s"} not in ${s.repo}: ${list(s.newMissing)}`;
  return `${s.missing.length} published file${s.missing.length === 1 ? "" : "s"} not in ${s.repo} (also in the previous version): ${list(s.missing)}`;
}

function provenanceText(p: PackageDiff): string {
  const yes = (v: { attested: boolean }) => (v.attested ? "has provenance" : "no provenance");
  if (!p.provenance.from) return `${p.to} ${yes(p.provenance.to)}`;
  return `${p.from} ${yes(p.provenance.from)}, ${p.to} ${yes(p.provenance.to)}`;
}

/** unpkg's file viewer anchors every line (#L12), so a finding opens at the exact line. */
export const fileUrl = (p: PackageDiff, file: string, line: number) => `https://app.unpkg.com/${p.name}@${p.to}/files/${file.split("/").map(encodeURIComponent).join("/")}#L${line}`;
const escape = (s: string) => s.replace(/[|<>`*_[\]]/g, (ch) => `\\${ch}`);
/** Inside a code span backslashes are literal, so only the characters that would end the span or the table cell change. */
const code = (s: string) => s.replace(/`/g, "'").replace(/\|/g, "\\|");
