import type { Signal } from "./model.js";
import { type Manifest, provenanceOf } from "./registry.js";

/** The npm account that published a version. Trusted publishing (OIDC from CI) shows as "GitHub Actions" or similar. */
export const publisherOf = (m: Manifest): string | null => (typeof m._npmUser?.name === "string" ? m._npmUser.name : null);
const trusted = (m: Manifest) => Boolean(m._npmUser?.trustedPublisher);

/** Maintainer names at publish time. Old manifests list them as "name <email>" strings. */
function maintainersOf(m: Manifest): string[] | null {
  if (!Array.isArray(m.maintainers)) return null;
  return m.maintainers.map((x) => (typeof x === "string" ? x.replace(/\s*<.*$/, "") : x?.name)).filter((n): n is string => typeof n === "string" && n !== "");
}

/**
 * SF1: who published the new version, compared with the old one, and maintainers added or removed. Always info: real
 * projects hand releases to new maintainers all the time (express's 2024 releases all came from people who weren't
 * maintainers of the version before), so a publisher change alone would bury the report in false alarms. The risky
 * cases are caught elsewhere: leaving trusted publishing loses provenance (high), and a takeover that adds code
 * shows up as new capabilities.
 */
export function publisherSignals(from: Manifest, to: Manifest): Signal[] {
  const out: Signal[] = [];
  const a = publisherOf(from);
  const b = publisherOf(to);
  const before = maintainersOf(from);
  if (a && b && a !== b) {
    const built = provenanceOf(to).attested ? "; built with provenance" : "";
    let message = `published by ${trusted(to) ? `${b} (trusted publishing)` : b}; ${from.version} by ${a}`;
    if (trusted(from) && !trusted(to)) message = `published by the account ${b}; ${from.version} came from trusted publishing${built}`;
    else if (!trusted(to) && before && !before.includes(b)) message = `published by ${b}, who wasn't a maintainer of ${from.version}${built}`;
    out.push({ kind: "publisher", risk: "info", message });
  }
  const after = maintainersOf(to);
  if (before && after) {
    const list = (names: string[]) => (names.length > 5 ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more` : names.join(", "));
    const added = after.filter((n) => !before.includes(n));
    const removed = before.filter((n) => !after.includes(n));
    const parts = [added.length ? `added ${list(added)}` : "", removed.length ? `removed ${list(removed)}` : ""].filter(Boolean);
    if (parts.length) out.push({ kind: "maintainers", risk: "info", message: `maintainers ${parts.join("; ")}` });
  }
  return out;
}

/** Publish time from npm's upload record ("tmp/name_1.2.3_1733881213247_0.23..."), so no full packument is needed. */
export function publishedAt(m: Manifest): number | undefined {
  const t = /_(\d{13})_/.exec(m._npmOperationalInternal?.tmp ?? "");
  return t ? Number(t[1]) : undefined;
}

/** SF2: a version published less than `hours` ago. npm lets authors unpublish for 72 hours, and most malicious releases are pulled within days. */
export function freshSignal(published: number, hours: number, now: number): Signal | undefined {
  const age = Math.max(0, now - published);
  if (hours <= 0 || age >= hours * 3_600_000) return undefined;
  const minutes = Math.floor(age / 60_000);
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  const ago = `${n} ${unit}${n === 1 ? "" : "s"}`;
  return { kind: "fresh-release", risk: "review", message: `published ${ago} ago (less than ${hours} hours)` };
}
