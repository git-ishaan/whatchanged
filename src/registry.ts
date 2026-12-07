import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
/** The timeout covers the whole response, body included: tarballs of large packages need minutes on a slow link. */
const METADATA_TIMEOUT = 60_000;
const TARBALL_TIMEOUT = 300_000;

/** The fields of a published version's manifest that whatchanged uses. */
export interface Manifest {
  name: string;
  version: string;
  gitHead?: string;
  /** The account that published this version; trustedPublisher is set for npm trusted publishing (OIDC). */
  _npmUser?: { name?: string; trustedPublisher?: unknown };
  /** Maintainers when this version was published: objects, or "name <email>" strings in old manifests. */
  maintainers?: ({ name?: string } | string)[];
  /** npm's upload record; its tmp path holds the publish time in milliseconds. */
  _npmOperationalInternal?: { tmp?: string };
  repository?: string | { type?: string; url?: string; directory?: string };
  dist: {
    tarball: string;
    integrity?: string;
    shasum?: string;
    attestations?: { url?: string; provenance?: { predicateType?: string } };
  };
}

export class RegistryError extends Error {
  override name = "RegistryError";
}

export interface RegistryOptions {
  registry: string;
  /** Folder for cached tarballs, or null for no cache. */
  cacheDir: string | null;
  fetch?: typeof fetch;
}

export function defaultCacheDir(): string {
  if (process.env.WHATCHANGED_CACHE) return process.env.WHATCHANGED_CACHE;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "whatchanged", "cache");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "whatchanged");
}

export class Registry {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: RegistryOptions) {
    this.base = options.registry.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** One version's manifest. `spec` is an exact version or a dist-tag such as "latest". */
  async manifest(name: string, spec: string): Promise<Manifest> {
    const res = await this.get(`${this.base}/${encodeName(name)}/${encodeURIComponent(spec)}`, "application/json");
    if (res.status === 404) throw new RegistryError(`${name}@${spec} is not on the registry. Check the name and version (\`npm view ${name} versions\`).`);
    await ok(res, `${name}@${spec}`);
    const body = (await readJson(res, `${name}@${spec}`)) as Partial<Manifest>;
    if (typeof body.version !== "string" || typeof body.dist?.tarball !== "string") throw new RegistryError(`The registry's answer for ${name}@${spec} has no version or tarball.`);
    return body as Manifest;
  }

  /** Every published version, oldest first by publish time. */
  async versions(name: string): Promise<{ versions: string[]; tags: Record<string, string> }> {
    const res = await this.get(`${this.base}/${encodeName(name)}`, "application/vnd.npm.install-v1+json");
    if (res.status === 404) throw new RegistryError(`${name} is not on the registry. Check the package name.`);
    await ok(res, name);
    const body = (await readJson(res, name)) as { versions?: Record<string, unknown>; "dist-tags"?: Record<string, string>; time?: Record<string, string> };
    const versions = Object.keys(body.versions ?? {});
    const time = body.time ?? {};
    versions.sort((a, b) => (time[a] && time[b] ? Date.parse(time[a]) - Date.parse(time[b]) : compareVersions(a, b)));
    return { versions, tags: body["dist-tags"] ?? {} };
  }

  /**
   * When a version was published, from the full packument's `time` map. Only used for registries whose manifests carry
   * no upload record. ponytail: downloads the whole packument (megabytes for big packages); fine as a fallback.
   */
  async publishTime(name: string, version: string): Promise<number | undefined> {
    const res = await this.get(`${this.base}/${encodeName(name)}`, "application/json");
    await ok(res, name);
    const time = ((await readJson(res, name)) as { time?: Record<string, unknown> }).time?.[version];
    const ms = typeof time === "string" ? Date.parse(time) : Number.NaN;
    return Number.isNaN(ms) ? undefined : ms;
  }

  /** The tarball, checked against the manifest's integrity hash and cached under that hash. */
  async tarball(manifest: Manifest): Promise<Buffer> {
    const expected = expectedHash(manifest);
    const cached = this.cachePath(expected);
    if (cached) {
      try {
        const body = readFileSync(cached);
        if (matches(body, expected)) return body;
      } catch {
        // Not cached yet.
      }
    }
    const res = await this.get(manifest.dist.tarball, "application/octet-stream", TARBALL_TIMEOUT);
    await ok(res, `${manifest.name}@${manifest.version} tarball`);
    let body: Buffer;
    try {
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw new RegistryError(`Downloading ${manifest.name}@${manifest.version} failed: ${(err as Error).message}. Check your connection and try again.`);
    }
    if (!matches(body, expected)) {
      throw new RegistryError(`The tarball for ${manifest.name}@${manifest.version} doesn't match its published ${expected.algorithm} hash. It may have been tampered with in transit; nothing was scanned.`);
    }
    if (cached) writeAtomic(cached, body);
    return body;
  }

  private cachePath(hash: ExpectedHash): string | undefined {
    if (!this.options.cacheDir) return undefined;
    return join(this.options.cacheDir, "tarballs", `${hash.algorithm}-${hash.hex}.tgz`);
  }

  private async get(url: string, accept: string, timeout = METADATA_TIMEOUT): Promise<Response> {
    let lastError: unknown;
    // One retry on network errors and 5xx: registries and CDNs fail transiently.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.fetchImpl(url, { headers: { accept, "user-agent": "whatchanged (+https://github.com/git-ishaan/whatchanged)" }, signal: AbortSignal.timeout(timeout) });
        if (res.status < 500 || attempt === 1) return res;
      } catch (err) {
        lastError = err;
      }
    }
    throw new RegistryError(`Couldn't reach ${new URL(url).host}: ${(lastError as Error)?.message ?? "server error"}. Check your connection or --registry.`);
  }
}

interface ExpectedHash {
  algorithm: "sha512" | "sha1";
  hex: string;
}

function expectedHash(manifest: Manifest): ExpectedHash {
  const sri = manifest.dist.integrity?.split(/\s+/).find((s) => s.startsWith("sha512-"));
  if (sri) return { algorithm: "sha512", hex: Buffer.from(sri.slice(7), "base64").toString("hex") };
  if (manifest.dist.shasum && /^[0-9a-f]{40}$/i.test(manifest.dist.shasum)) return { algorithm: "sha1", hex: manifest.dist.shasum.toLowerCase() };
  throw new RegistryError(`${manifest.name}@${manifest.version} has no integrity hash on the registry, so its tarball can't be verified.`);
}

const matches = (body: Buffer, hash: ExpectedHash) => createHash(hash.algorithm).update(body).digest("hex") === hash.hex;

function writeAtomic(path: string, body: Buffer): void {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, body);
    renameSync(tmp, path);
  } catch {
    // The cache is an optimization; a read-only or full disk shouldn't fail the scan.
  }
}

async function readJson(res: Response, what: string): Promise<unknown> {
  try {
    return await res.json();
  } catch (err) {
    throw new RegistryError(`The registry's answer for ${what} couldn't be read: ${(err as Error).message}.`);
  }
}

async function ok(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const hint = res.status === 401 || res.status === 403 ? " Private packages aren't supported yet." : "";
  throw new RegistryError(`The registry answered ${res.status} for ${what}.${hint}`);
}

/** "@scope/name" → "@scope%2fname", the form registries expect in a path. */
const encodeName = (name: string) => (name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name));

export function provenanceOf(manifest: Manifest): { attested: boolean } {
  return { attested: Boolean(manifest.dist.attestations?.provenance) };
}

/** Semver order for plain x.y.z(-pre) versions; enough to pick "the version before". */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.split("-", 2);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre, "en", { numeric: true });
}
