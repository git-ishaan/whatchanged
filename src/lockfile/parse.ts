import { parse as parseYaml } from "yaml";

/** Registry packages in a lockfile: name → every version installed. Git, file and link dependencies are left out. */
export type Installed = Map<string, Set<string>>;

export type LockfileKind = "npm" | "pnpm" | "yarn" | "bun";

export class LockfileError extends Error {
  override name = "LockfileError";
}

export function lockfileKind(path: string): LockfileKind | undefined {
  const base = path.split(/[\\/]/).at(-1) ?? "";
  if (base === "package-lock.json" || base === "npm-shrinkwrap.json") return "npm";
  if (base === "pnpm-lock.yaml") return "pnpm";
  if (base === "yarn.lock") return "yarn";
  if (base === "bun.lock") return "bun";
  return undefined;
}

export function parseLockfile(kind: LockfileKind, text: string, path: string): Installed {
  try {
    switch (kind) {
      case "npm":
        return parseNpm(text);
      case "pnpm":
        return parsePnpm(text);
      case "yarn":
        return text.includes("__metadata:") ? parseYarnBerry(text) : parseYarnClassic(text);
      case "bun":
        return parseBun(text);
    }
  } catch (err) {
    if (err instanceof LockfileError) throw err;
    throw new LockfileError(`Couldn't read ${path}: ${(err as Error).message}`);
  }
}

const add = (out: Installed, name: string, version: string) => {
  if (!/^\d+\.\d+\.\d+/.test(version)) return; // git hashes, tags, file paths
  let set = out.get(name);
  if (!set) out.set(name, (set = new Set()));
  set.add(version);
};

/** "name@1.2.3" or "@scope/name@1.2.3" → [name, "1.2.3"]. */
function splitIdent(ident: string): [string, string] | undefined {
  const at = ident.indexOf("@", ident.startsWith("@") ? 1 : 0);
  return at <= 0 ? undefined : [ident.slice(0, at), ident.slice(at + 1)];
}

const fromRegistry = (resolved: unknown) => resolved === undefined || (typeof resolved === "string" && /^https?:\/\//.test(resolved) && !/codeload\.github\.com|\/tarball\//.test(resolved));

// npm: lockfileVersion 2 and 3 list "packages" by install path; version 1 nests "dependencies".
function parseNpm(text: string): Installed {
  const lock = JSON.parse(text) as { packages?: Record<string, NpmEntry>; dependencies?: Record<string, NpmV1Entry> };
  const out: Installed = new Map();
  if (lock.packages) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path === "" || entry.link || !path.includes("node_modules/")) continue;
      if (!fromRegistry(entry.resolved) || typeof entry.version !== "string") continue;
      const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
      add(out, name, entry.version);
    }
    return out;
  }
  const walk = (deps: Record<string, NpmV1Entry> | undefined) => {
    for (const [name, entry] of Object.entries(deps ?? {})) {
      if (typeof entry.version === "string") {
        const alias = /^npm:(.+)$/.exec(entry.version);
        const ident = alias ? splitIdent(alias[1] as string) : undefined;
        if (fromRegistry(entry.resolved)) {
          if (ident) add(out, ident[0], ident[1]);
          else add(out, name, entry.version);
        }
      }
      walk(entry.dependencies);
    }
  };
  walk(lock.dependencies);
  return out;
}
interface NpmEntry {
  version?: string;
  resolved?: string;
  name?: string;
  link?: boolean;
}
interface NpmV1Entry {
  version?: string;
  resolved?: string;
  dependencies?: Record<string, NpmV1Entry>;
}

// pnpm: "packages" keys are "/name@1.2.3" (v6), "name@1.2.3" (v9) or "/name/1.2.3" (v5), with optional "(peer@x)" suffixes.
function parsePnpm(text: string): Installed {
  const lock = parseYaml(text) as { lockfileVersion?: unknown; packages?: Record<string, { resolution?: { tarball?: string; repo?: string; type?: string } } | null> } | null;
  // Version 5 keys are "/name/1.2.3_peer@x"; from version 6 on they're "/name@1.2.3(peer@x)" (v9 drops the slash).
  const slashKeys = Number.parseFloat(String(lock?.lockfileVersion ?? "9")) < 6;
  const out: Installed = new Map();
  for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
    const resolution = entry?.resolution;
    if (resolution && (resolution.repo || resolution.type === "directory" || (resolution.tarball && !fromRegistry(resolution.tarball)))) continue;
    const bare = key.replace(/^\//, "");
    if (slashKeys) {
      const slash = bare.lastIndexOf("/");
      if (slash > 0) add(out, bare.slice(0, slash), (bare.slice(slash + 1).split("_")[0] ?? ""));
      continue;
    }
    const ident = splitIdent(bare.replace(/\(.*$/, ""));
    if (ident) add(out, ident[0], ident[1]);
  }
  return out;
}

// Yarn 1: blocks of `"name@^1", name@^1.1:` followed by indented `version "1.2.3"` and `resolved "…"` lines.
function parseYarnClassic(text: string): Installed {
  const out: Installed = new Map();
  let name: string | undefined;
  let version: string | undefined;
  let resolved: string | undefined;
  const flush = () => {
    if (name && version && fromRegistry(resolved)) add(out, name, version);
    name = version = resolved = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#") || line.trim() === "") continue;
    if (!line.startsWith(" ")) {
      flush();
      const first = (line.replace(/:$/, "").split(",")[0] ?? "").trim().replace(/^"|"$/g, "");
      const alias = /@npm:(.+)$/.exec(first);
      name = alias ? splitIdent(alias[1] as string)?.[0] : splitIdent(first)?.[0];
      continue;
    }
    const field = /^\s+(version|resolved)\s+"?([^"]*)"?$/.exec(line);
    if (field?.[1] === "version") version = field[2];
    else if (field?.[1] === "resolved") resolved = field[2];
  }
  flush();
  return out;
}

// Yarn 2+: YAML; each entry's "resolution" is "name@npm:1.2.3". Workspaces, patches and git sources are left out.
function parseYarnBerry(text: string): Installed {
  const lock = parseYaml(text) as Record<string, { resolution?: string; version?: string } | undefined>;
  const out: Installed = new Map();
  for (const [key, entry] of Object.entries(lock)) {
    if (key === "__metadata" || typeof entry?.resolution !== "string") continue;
    const m = /^(@?[^@]+)@npm:(\d[^\s]*)$/.exec(entry.resolution);
    if (m) add(out, m[1] as string, m[2] as string);
  }
  return out;
}

// bun.lock (Bun 1.2+): JSON with trailing commas; "packages" values start with "name@version".
function parseBun(text: string): Installed {
  const lock = JSON.parse(stripTrailingCommas(text)) as { packages?: Record<string, unknown[]> };
  const out: Installed = new Map();
  for (const value of Object.values(lock.packages ?? {})) {
    const ident = typeof value[0] === "string" ? splitIdent(value[0]) : undefined;
    // Registry entries are [ident, registryUrl, info, integrity]; git, file and workspace entries differ.
    if (ident && typeof value[3] === "string" && value[3].startsWith("sha")) add(out, ident[0], ident[1]);
  }
  return out;
}

export function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}
