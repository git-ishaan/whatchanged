import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

export type FileTree = Record<string, string | Buffer>;

export interface TarEntry {
  name: string;
  body?: string | Buffer;
  /** Tar type flag: "0" file, "2" symlink, "5" directory, "L" GNU long name, "x" PAX header. */
  type?: string;
  linkname?: string;
}

/** A minimal ustar writer, so tests can build any archive, including malicious ones. */
export function tar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? "");
    const header = Buffer.alloc(512);
    header.write(e.name.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(e.type ?? "0", 156);
    if (e.linkname) header.write(e.linkname, 157);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** An npm-style .tgz: every file under "package/". */
export function tarball(files: FileTree): Buffer {
  return gzipSync(tar(Object.entries(files).map(([name, body]) => ({ name: `package/${name}`, body }))));
}

export interface FakeVersion {
  files: FileTree;
  provenance?: boolean;
  /** Serve a tarball that doesn't match the published integrity. */
  tamper?: boolean;
  /** Extra manifest fields, such as gitHead and repository. */
  manifest?: Record<string, unknown>;
  /** Publish time in the packument's time map (ISO 8601). Default: 2026-01-01 plus one day per version. */
  published?: string;
}

export interface FakeRegistry {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

/** A local npm registry serving per-version manifests, abbreviated packuments and tarballs. */
export async function fakeRegistry(packages: Record<string, Record<string, FakeVersion>>): Promise<FakeRegistry> {
  const requests: string[] = [];
  const tarballs = new Map<string, Buffer>();
  let base = "";
  const manifests = new Map<string, Record<string, unknown>>();
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0] as string);
    requests.push(path);
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    if (path.startsWith("/-/tarballs/")) {
      const body = tarballs.get(path);
      return body ? send(200, body, "application/octet-stream") : send(404, { error: "not found" });
    }
    const match = /^\/((?:@[^/]+\/)?[^/@]+)(?:\/([^/]+))?$/.exec(path);
    const name = match?.[1];
    const spec = match?.[2];
    const versions = name ? packages[name] : undefined;
    if (!name || !versions) return send(404, { error: "not found" });
    const ordered = Object.keys(versions);
    if (spec === undefined) {
      const time = Object.fromEntries(ordered.map((v, i) => [v, versions[v]?.published ?? new Date(Date.UTC(2026, 0, 1 + i)).toISOString()]));
      return send(200, { name, "dist-tags": { latest: ordered.at(-1) }, versions: Object.fromEntries(ordered.map((v) => [v, manifests.get(`${name}@${v}`)])), time });
    }
    const version = spec === "latest" ? ordered.at(-1) : spec;
    const manifest = version ? manifests.get(`${name}@${version}`) : undefined;
    return manifest ? send(200, manifest) : send(404, { error: "version not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [name, versions] of Object.entries(packages)) {
    for (const [version, v] of Object.entries(versions)) {
      const body = tarball({ "package.json": JSON.stringify({ name, version }), ...v.files });
      const tarPath = `/-/tarballs/${name}-${version}.tgz`;
      const integrity = `sha512-${createHash("sha512").update(body).digest("base64")}`;
      tarballs.set(tarPath, v.tamper ? Buffer.concat([body, Buffer.from("x")]) : body);
      manifests.set(`${name}@${version}`, {
        name,
        version,
        ...v.manifest,
        dist: { tarball: `${base}${tarPath}`, integrity, ...(v.provenance ? { attestations: { url: `${base}/attestations`, provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } : {}) },
      });
    }
  }
  return { url: base, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Captured> {
  const { main } = await import("../src/cli.js");
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    stdout: (s) => (stdout += `${s}\n`),
    stderr: (s) => (stderr += `${s}\n`),
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? {},
    isTTY: false,
  });
  return { code, stdout, stderr };
}
