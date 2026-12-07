import { diffVersions } from "./diff.js";
import type { Capability, PackageDiff, VersionScan } from "./model.js";
import { compareVersions, provenanceOf, type Manifest, type Registry, RegistryError } from "./registry.js";
import { scanVersion } from "./scan/index.js";
import { freshSignal, publishedAt, publisherOf, publisherSignals } from "./signals.js";
import { checkSource, type SourceOptions } from "./source.js";
import { readTarball, type TarLimits, DEFAULT_LIMITS } from "./tar.js";

export interface PackageRange {
  name: string;
  /** Older version, or undefined for "the version before `to`". null means a newly added package. */
  from: string | null | undefined;
  to: string;
  /** In lockfile mode: the lockfile and the line that records the new version, for SARIF locations. */
  lockfile?: { file: string; line?: number };
  /** In lockfile mode (SF4): the packages that pull this one in, from the project's direct dependency down; [] when direct. */
  via?: string[];
}

/**
 * Parses "pkg@1.2.3..1.2.4", "@scope/pkg@1.0.0..2.0.0", "pkg@1.2.4" (compare with the version before it)
 * and "pkg" (the version before latest, and latest).
 */
export function parseRange(spec: string): PackageRange {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  const name = at === -1 ? spec : spec.slice(0, at);
  const versions = at === -1 ? "" : spec.slice(at + 1);
  if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) throw new RegistryError(`"${spec}" isn't a package name. Use name@old..new, for example zod@3.23.8..3.24.1.`);
  if (versions === "") return { name, from: undefined, to: "latest" };
  const parts = versions.split("..");
  // Versions and dist-tags: "1.2.3", "2.0.0-beta.1", "latest", "next".
  if (!parts.every((p) => p === "" || /^[0-9A-Za-z][\w.+-]*$/.test(p))) throw new RegistryError(`"${spec}" has an invalid version. Use name@old..new, for example zod@3.23.8..3.24.1.`);
  if (parts.length === 1) return { name, from: undefined, to: parts[0] as string };
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new RegistryError(`"${spec}" should look like name@old..new, for example zod@3.23.8..3.24.1.`);
  return { name, from: parts[0], to: parts[1] };
}

interface Loaded {
  manifest: Manifest;
  paths: Set<string>;
  scan: VersionScan;
}

export class Comparer {
  /** Scans are cached per name@version: lockfile mode often scans the same version for two updates. */
  private readonly scans = new Map<string, Promise<Loaded>>();

  constructor(
    private readonly registry: Registry,
    private readonly limits: TarLimits = DEFAULT_LIMITS,
    /** Set to compare published files with the repository (F10). */
    private readonly source?: SourceOptions,
    /** SF2: flag versions published less than this many hours ago; 0 turns it off. */
    private readonly freshHours = 0,
  ) {}

  async compare(range: PackageRange, allowed?: ReadonlySet<Capability>): Promise<PackageDiff> {
    // When both versions are known, download them at the same time.
    const early = range.from ? this.load(range.name, range.from) : undefined;
    early?.catch(() => {}); // awaited below; this only stops an early failure from being reported as unhandled
    const to = await this.load(range.name, range.to);
    const fromVersion = range.from === undefined ? await this.previousVersion(range.name, to.manifest.version) : range.from;
    const from = fromVersion === null ? null : await (early ?? this.load(range.name, fromVersion));
    let added = 0;
    let removed = 0;
    for (const path of to.paths) if (!from?.paths.has(path)) added++;
    if (from) for (const path of from.paths) if (!to.paths.has(path)) removed++;
    const signals = from ? publisherSignals(from.manifest, to.manifest) : [];
    let published = publishedAt(to.manifest);
    if (published === undefined && this.freshHours > 0) published = await this.registry.publishTime(range.name, to.manifest.version).catch((err) => {
        if (err instanceof RegistryError) return undefined; // best effort: an unknown age isn't flagged
        throw err;
      });
    const fresh = published === undefined ? undefined : freshSignal(published, this.freshHours, Date.now());
    if (fresh) signals.push(fresh);
    const diff = diffVersions({
      name: range.name,
      from: from ? { version: from.manifest.version, scan: from.scan, provenance: provenanceOf(from.manifest) } : null,
      to: { version: to.manifest.version, scan: to.scan, provenance: provenanceOf(to.manifest) },
      fileCounts: { added, removed },
      ...(allowed ? { allowed } : {}),
      signals,
    });
    const publisher = { from: from ? publisherOf(from.manifest) : null, to: publisherOf(to.manifest) };
    if (publisher.from || publisher.to) diff.publisher = publisher;
    if (published !== undefined) diff.published = new Date(published).toISOString();
    if (range.via) diff.via = range.via;
    if (this.source) {
      const check = await checkSource(to.manifest, to.paths, this.source);
      // A file that wasn't in the source and is new in this version is the shape of a publish-time injection.
      const newMissing = check.missing.filter((p) => !from?.paths.has(p));
      diff.source = newMissing.length > 0 ? { ...check, newMissing } : check;
      if (newMissing.length > 0 && (diff.risk === null || diff.risk === "info")) diff.risk = "review";
    }
    return diff;
  }

  private load(name: string, spec: string): Promise<Loaded> {
    const key = `${name}@${spec}`;
    let pending = this.scans.get(key);
    if (!pending) {
      pending = (async () => {
        const manifest = await this.registry.manifest(name, spec);
        const files = readTarball(await this.registry.tarball(manifest), this.limits);
        // Only paths are kept: file contents are dropped once scanned, so lockfile mode stays light on memory.
        return { manifest, paths: new Set(files.keys()), scan: scanVersion(files) };
      })();
      this.scans.set(key, pending);
    }
    return pending;
  }

  /** The highest earlier version: stable versions compare with stable ones, prereleases with anything. */
  private async previousVersion(name: string, version: string): Promise<string> {
    const { versions } = await this.registry.versions(name);
    const stable = !version.includes("-");
    const earlier = versions.filter((v) => compareVersions(v, version) < 0 && (!stable || !v.includes("-"))).sort(compareVersions);
    const previous = earlier.at(-1);
    if (!previous) throw new RegistryError(`${name}@${version} is the first version, so there's nothing to compare it with. Name both versions: ${name}@old..new.`);
    return previous;
  }
}
