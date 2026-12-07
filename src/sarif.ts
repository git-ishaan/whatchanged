import { createHash } from "node:crypto";
import { CAPABILITIES, CAPABILITY_LABELS, type Report, type Risk } from "./model.js";
import { fileUrl } from "./render.js";

const GUIDE = "https://github.com/git-ishaan/whatchanged/blob/main/docs/guide.md";
const PACKAGE_RULES = {
  "not-scanned": "A file in the new version couldn't be parsed, so a capability could hide in it",
  "provenance-lost": "The new version has no provenance attestation; the old one did",
  "new-unpublished-source": "New published files aren't in the repository at the commit the version was published from",
  publisher: "The new version was published by someone who wasn't a maintainer before, or not by trusted publishing",
  "fresh-release": "The new version was published very recently",
  "not-compared": "The update couldn't be compared, so nothing was checked",
} as const;
type RuleId = (typeof CAPABILITIES)[number] | keyof typeof PACKAGE_RULES;
const LEVEL: Record<Exclude<Risk, "info">, string> = { high: "error", review: "warning" };

export interface Location {
  file: string;
  line?: number;
}

/**
 * SARIF 2.1.0 for GitHub code scanning and other dashboards. Only review and high items become results; info items stay
 * in the text, Markdown and JSON reports. `locate` gives the lockfile line of an update (lockfile mode); without it a
 * result points at the package file on unpkg, or the version's npm page.
 */
export function toSarif(report: Report, locate: (name: string, to: string) => Location | undefined = () => undefined) {
  const rules = [
    ...CAPABILITIES.map((c) => ({ id: c, shortDescription: { text: `The update adds ${CAPABILITY_LABELS[c]} the old version didn't have` }, helpUri: `${GUIDE}#reading-the-report` })),
    ...Object.entries(PACKAGE_RULES).map(([id, text]) => ({ id, shortDescription: { text }, helpUri: `${GUIDE}#reading-the-report` })),
  ];
  const index = new Map(rules.map((r, i) => [r.id, i]));
  const results: object[] = [];
  const add = (ruleId: RuleId, risk: Risk, name: string, to: string, text: string, fallback: { uri: string; line?: number }, key: string) => {
    if (risk === "info") return;
    const at = locate(name, to);
    const artifactLocation = at ? { uri: at.file, uriBaseId: "%SRCROOT%" } : { uri: fallback.uri };
    const line = at ? at.line : fallback.line;
    const region = line ? { region: { startLine: line } } : {};
    results.push({
      ruleId,
      ruleIndex: index.get(ruleId) ?? -1,
      level: LEVEL[risk],
      message: { text },
      locations: [{ physicalLocation: { artifactLocation, ...region } }],
      partialFingerprints: { "whatchanged/v1": createHash("sha256").update(`${name}@${to}\0${ruleId}\0${key}`).digest("hex").slice(0, 32) },
      properties: { package: name, to, risk },
    });
  };

  for (const p of report.packages) {
    const title = `${p.name} ${p.from ?? "(new)"} → ${p.to}`;
    const page = { uri: `https://www.npmjs.com/package/${p.name}/v/${p.to}` };
    const file = (path: string, line: number) => ({ uri: fileUrl(p, path, line).replace(/#L\d+$/, ""), line });
    for (const c of p.added) {
      const first = c.where[0];
      const where = first ? ` at ${first.file}:${first.line}${c.where.length > 1 ? ` and ${c.where.length - 1} more` : ""} (${fileUrl(p, first.file, first.line)})` : "";
      const what = c.capability === "url" ? (c.sample ?? c.detail) : c.detail;
      add(c.capability, c.risk, p.name, p.to, `${title}: ${c.newCapability ? "new" : "more"} ${CAPABILITY_LABELS[c.capability]}: ${what}${where}.`, first ? file(first.file, first.line) : page, c.detail);
    }
    if (p.provenance.from?.attested && !p.provenance.to.attested) add("provenance-lost", "high", p.name, p.to, `${title}: ${p.from} has provenance, ${p.to} doesn't.`, page, "");
    for (const u of p.unscanned) add("not-scanned", "review", p.name, p.to, `${title}: ${u.file} couldn't be scanned (${u.reason}), so a capability could hide in it.`, file(u.file, 1), `unscanned ${u.file}`);
    if (p.source?.newMissing?.length) add("new-unpublished-source", "review", p.name, p.to, `${title}: published files not in ${p.source.repo}: ${p.source.newMissing.join(", ")}.`, page, p.source.newMissing.join(","));
    for (const s of p.signals) if (s.kind !== "maintainers") add(s.kind, s.risk, p.name, p.to, `${title}: ${s.message}.`, page, s.kind);
  }
  for (const s of report.skipped) {
    const at = s.name.lastIndexOf("@");
    const [name, to] = at > 0 ? [s.name.slice(0, at), s.name.slice(at + 1)] : [s.name, ""];
    add("not-compared", "review", name, to, `${s.name} wasn't compared: ${s.reason}`, { uri: `https://www.npmjs.com/package/${name}` }, "");
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{ tool: { driver: { name: "whatchanged", version: report.version, informationUri: "https://github.com/git-ishaan/whatchanged", rules } }, results }],
  };
}
