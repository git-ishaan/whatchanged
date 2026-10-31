import { gunzipSync } from "node:zlib";

export interface TarLimits {
  /** Largest gzip file accepted, in bytes. */
  maxCompressed: number;
  /** Largest total size after decompression, in bytes (guards against gzip bombs). */
  maxUnpacked: number;
  maxEntries: number;
}

export const DEFAULT_LIMITS: TarLimits = { maxCompressed: 100 * 1024 * 1024, maxUnpacked: 512 * 1024 * 1024, maxEntries: 50_000 };

export class TarError extends Error {
  override name = "TarError";
}

const BLOCK = 512;

/**
 * Reads an npm package tarball (.tgz) into memory: path → contents, with the leading "package/" folder removed.
 * Nothing is written to disk. Entries that try to leave the package (absolute paths, "..") make the whole
 * archive invalid; links and other non-file entries are ignored.
 */
export function readTarball(gz: Uint8Array, limits: TarLimits = DEFAULT_LIMITS): Map<string, Buffer> {
  if (gz.byteLength > limits.maxCompressed) throw new TarError(`archive is ${gz.byteLength} bytes, over the ${limits.maxCompressed}-byte limit`);
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.maxUnpacked });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ERR_BUFFER_TOO_LARGE" || /Cannot create a Buffer larger/.test((err as Error).message)) throw new TarError(`archive unpacks to more than ${limits.maxUnpacked} bytes`);
    throw new TarError(`not a gzip archive: ${(err as Error).message}`);
  }

  const files = new Map<string, Buffer>();
  let entries = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  for (let offset = 0; offset + BLOCK <= tar.length; ) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // end of archive
    verifyChecksum(header, offset);
    if (++entries > limits.maxEntries) throw new TarError(`archive has more than ${limits.maxEntries} entries`);
    const size = readSize(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] ?? 0);
    const start = offset + BLOCK;
    const end = start + size;
    if (end > tar.length) throw new TarError(`entry at byte ${offset} is truncated`);
    const body = tar.subarray(start, end);
    offset = start + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "L") {
      longName = cString(body);
      continue;
    }
    if (type === "x") {
      paxPath = paxRecords(body).get("path") ?? paxPath;
      continue;
    }
    if (type === "g") continue;
    const name = paxPath ?? longName ?? ustarName(header);
    longName = undefined;
    paxPath = undefined;
    if (type !== "0" && type !== "\0" && type !== "7") continue; // directories, links, devices
    const path = packagePath(name);
    if (path !== undefined) files.set(path, Buffer.from(body));
  }
  return files;
}

/** "package/lib/a.js" → "lib/a.js". Throws on any path that could point outside the package. */
function packagePath(raw: string): string | undefined {
  const name = raw.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) throw new TarError(`archive entry has an absolute path: ${raw}`);
  const parts = name.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) throw new TarError(`archive entry leaves the package folder: ${raw}`);
  // npm packs everything under one top folder, usually "package/".
  const rest = parts.slice(1);
  return rest.length === 0 ? undefined : rest.join("/");
}

function verifyChecksum(header: Buffer, offset: number): void {
  const stored = parseInt(cString(header.subarray(148, 156)).trim() || "0", 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  if (sum !== stored) throw new TarError(`corrupt archive: bad header checksum at byte ${offset}`);
}

function readSize(field: Buffer): number {
  // Sizes over 8 GB use base-256 (high bit set); no npm package comes close, so reject them.
  if (((field[0] ?? 0) & 0x80) !== 0) throw new TarError("archive entry is too large");
  const size = parseInt(cString(field).trim() || "0", 8);
  if (!Number.isFinite(size) || size < 0) throw new TarError("archive entry has an invalid size");
  return size;
}

function ustarName(header: Buffer): string {
  const name = cString(header.subarray(0, 100));
  const isUstar = cString(header.subarray(257, 263)).startsWith("ustar");
  const prefix = isUstar ? cString(header.subarray(345, 500)) : "";
  return prefix ? `${prefix}/${name}` : name;
}

function cString(buf: Buffer): string {
  const nul = buf.indexOf(0);
  return buf.subarray(0, nul === -1 ? buf.length : nul).toString("utf8");
}

/** PAX extended header: "<length> <key>=<value>\n" records. */
function paxRecords(body: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    const space = body.indexOf(0x20, i);
    if (space === -1) break;
    const length = parseInt(body.subarray(i, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = body.subarray(space + 1, i + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1) out.set(record.slice(0, eq), record.slice(eq + 1));
    i += length;
  }
  return out;
}
