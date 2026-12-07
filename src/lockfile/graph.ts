import { parse as parseYaml } from "yaml";
import { type LockfileKind, stripTrailingCommas } from "./parse.js";

/** Installed packages and what each depends on. Roots are the project's own packages (workspaces included). */
interface Graph {
  roots: string[];
  nodes: Map<string, { name: string; version: string; deps: string[] }>;
}

/**
 * SF4: for each installed name@version, the shortest chain of packages from the project to it: [] for a direct
 * dependency, ["express", "body-parser"] for one that express's body-parser pulled in. Unknown → undefined.
 * Yarn 1 lockfiles don't record direct dependencies, so they need the package.json beside the lockfile.
 */
export function dependencyPaths(kind: LockfileKind, text: string, packageJson?: string): (name: string, version: string) => string[] | undefined {
  let graph: Graph | undefined;
  try {
    graph = build(kind, text, packageJson);
  } catch {
    graph = undefined; // a path is a nicety: a lockfile the graph can't follow still gets compared
  }
  if (!graph) return () => undefined;
  const { nodes, roots } = graph;
  // Breadth-first from the project's packages: the first time a package is reached is by its shortest chain.
  const chain = new Map<string, string[]>();
  let frontier: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const dep of nodes.get(root)?.deps ?? []) {
      if (seen.has(dep) || !nodes.has(dep)) continue;
      seen.add(dep);
      chain.set(dep, []);
      frontier.push(dep);
    }
  }
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      const node = nodes.get(id);
      if (!node) continue;
      for (const dep of node.deps) {
        if (seen.has(dep) || !nodes.has(dep)) continue;
        seen.add(dep);
        chain.set(dep, [...(chain.get(id) ?? []), node.name]);
        next.push(dep);
      }
    }
    frontier = next;
  }
  const best = new Map<string, string[]>();
  for (const [id, path] of chain) {
    const node = nodes.get(id);
    if (!node || roots.includes(id)) continue;
    const key = `${node.name}@${node.version}`;
    const known = best.get(key);
    if (!known || path.length < known.length) best.set(key, path);
  }
  return (name, version) => best.get(`${name}@${version}`);
}

function build(kind: LockfileKind, text: string, packageJson?: string): Graph | undefined {
  if (kind === "npm") return npmGraph(text);
  if (kind === "pnpm") return pnpmGraph(text);
  if (kind === "bun") return bunGraph(text);
  return text.includes("__metadata:") ? berryGraph(text) : yarnClassicGraph(text, packageJson);
}

const depNames = (entry: Record<string, unknown> | undefined) => {
  const out: [string, string][] = [];
  for (const field of ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"]) {
    const deps = entry?.[field];
    if (deps && typeof deps === "object") for (const [name, spec] of Object.entries(deps)) out.push([name, typeof spec === "string" ? spec : ((spec as { version?: string })?.version ?? "")]);
  }
  return out;
};

const splitIdent = (ident: string): [string, string] | undefined => {
  const at = ident.indexOf("@", ident.startsWith("@") ? 1 : 0);
  return at <= 0 ? undefined : [ident.slice(0, at), ident.slice(at + 1)];
};

/** npm 7+ ("packages" by install path): a dependency resolves to the nearest node_modules folder that has it, as in Node. */
function npmGraph(text: string): Graph | undefined {
  const lock = JSON.parse(text) as { packages?: Record<string, Record<string, unknown>> };
  const packages = lock.packages;
  if (!packages) return undefined; // lockfile version 1: ponytail: no paths; it's been superseded since npm 7
  const resolve = (from: string, dep: string): string | undefined => {
    let dir = from;
    for (;;) {
      const candidate = `${dir ? `${dir}/` : ""}node_modules/${dep}`;
      const entry = packages[candidate];
      if (entry) return entry.link && typeof entry.resolved === "string" ? entry.resolved : candidate;
      if (dir === "") return undefined;
      const up = dir.lastIndexOf("/node_modules/");
      dir = up === -1 ? "" : dir.slice(0, up);
    }
  };
  const nodes: Graph["nodes"] = new Map();
  const roots: string[] = [];
  for (const [path, entry] of Object.entries(packages)) {
    const isPackage = path.includes("node_modules/");
    if (!isPackage) roots.push(path); // "" and workspace folders
    if (entry.link) continue;
    const name = typeof entry.name === "string" ? entry.name : path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const deps = depNames(isPackage ? { dependencies: entry.dependencies, optionalDependencies: entry.optionalDependencies, peerDependencies: entry.peerDependencies } : entry)
      .map(([dep]) => resolve(path, dep))
      .filter((id): id is string => id !== undefined);
    nodes.set(path, { name, version: String(entry.version ?? ""), deps });
  }
  return { roots, nodes };
}

/** pnpm 6+: importers list each workspace's dependencies; snapshots (v9) or packages (v6–8) list each package's. */
function pnpmGraph(text: string): Graph | undefined {
  const lock = parseYaml(text) as { lockfileVersion?: unknown; importers?: Record<string, Record<string, unknown>>; packages?: Record<string, Record<string, unknown> | null>; snapshots?: Record<string, Record<string, unknown> | null> } | null;
  if (!lock || Number.parseFloat(String(lock.lockfileVersion ?? "9")) < 6) return undefined; // ponytail: v5 keys ("/name/1.2.3_peer") not followed
  const entries = lock.snapshots ?? lock.packages ?? {};
  const nodes: Graph["nodes"] = new Map();
  const id = (name: string, version: string) => (version.startsWith("link:") ? undefined : `${name}@${version}`);
  for (const [key, entry] of Object.entries(entries)) {
    const bare = key.replace(/^\//, "");
    const ident = splitIdent(bare.replace(/\(.*$/, ""));
    if (!ident) continue;
    const deps = depNames({ dependencies: entry?.dependencies, optionalDependencies: entry?.optionalDependencies }).map(([n, v]) => id(n, v)).filter((x): x is string => x !== undefined);
    nodes.set(bare, { name: ident[0], version: ident[1], deps });
  }
  const roots: string[] = [];
  // Single-project lockfiles before v9 list the dependencies at the top level instead of under importers.
  for (const [path, importer] of Object.entries(lock.importers ?? { ".": lock as Record<string, unknown> })) {
    const rootId = `importer:${path}`;
    roots.push(rootId);
    nodes.set(rootId, { name: path, version: "", deps: depNames(importer).map(([n, v]) => id(n, v)).filter((x): x is string => x !== undefined) });
  }
  return { roots, nodes };
}

/** Yarn 2+: entries keyed by every range that resolved to them; workspace entries ("app@workspace:.") are the roots. */
function berryGraph(text: string): Graph {
  const lock = parseYaml(text) as Record<string, { resolution?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } | undefined>;
  const bySpec = new Map<string, string>();
  for (const key of Object.keys(lock)) for (const spec of key.split(",")) bySpec.set(spec.trim(), key);
  const nodes: Graph["nodes"] = new Map();
  const roots: string[] = [];
  for (const [key, entry] of Object.entries(lock)) {
    if (key === "__metadata" || typeof entry?.resolution !== "string") continue;
    const ident = splitIdent(entry.resolution);
    if (!ident) continue;
    if (ident[1].startsWith("workspace:")) roots.push(key);
    const deps = depNames(entry as Record<string, unknown>)
      .map(([n, range]) => bySpec.get(`${n}@${range}`) ?? bySpec.get(`${n}@npm:${range}`))
      .filter((x): x is string => x !== undefined);
    nodes.set(key, { name: ident[0], version: ident[1].replace(/^npm:/, ""), deps });
  }
  return { roots, nodes };
}

/** Yarn 1: entries keyed by every range that resolved to them; direct dependencies come from package.json. */
function yarnClassicGraph(text: string, packageJson?: string): Graph | undefined {
  if (!packageJson) return undefined;
  const bySpec = new Map<string, string>();
  const nodes: Graph["nodes"] = new Map();
  let key: string | undefined;
  let inDeps = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#") || line.trim() === "") continue;
    if (!line.startsWith(" ")) {
      key = line.replace(/:$/, "");
      const specs = key.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
      const ident = splitIdent((specs[0] ?? "").replace(/@npm:.*$/, "")) ?? splitIdent(specs[0] ?? "");
      nodes.set(key, { name: ident?.[0] ?? key, version: "", deps: [] });
      for (const spec of specs) bySpec.set(spec, key);
      inDeps = false;
      continue;
    }
    const node = key === undefined ? undefined : nodes.get(key);
    if (!node) continue;
    const version = /^ {2}version "?([^"]+)"?$/.exec(line);
    if (version) node.version = version[1] as string;
    if (/^ {2}\S/.test(line)) inDeps = /^ {2}(dependencies|optionalDependencies):$/.test(line);
    else if (inDeps) {
      const dep = /^ {4}"?([^"\s]+)"? "?([^"]+)"?$/.exec(line);
      if (dep) node.deps.push(`${dep[1]}@${dep[2]}`);
    }
  }
  for (const node of nodes.values()) node.deps = node.deps.map((spec) => bySpec.get(spec)).filter((x): x is string => x !== undefined);
  const pkg = JSON.parse(packageJson) as Record<string, unknown>;
  nodes.set("project", { name: "project", version: "", deps: depNames(pkg).map(([n, range]) => bySpec.get(`${n}@${range}`)).filter((x): x is string => x !== undefined) });
  return { roots: ["project"], nodes };
}

/** bun.lock: packages keyed by install path ("debug/ms" is ms nested under debug); workspaces list direct dependencies. */
function bunGraph(text: string): Graph {
  const lock = JSON.parse(stripTrailingCommas(text)) as { workspaces?: Record<string, Record<string, unknown>>; packages?: Record<string, unknown[]> };
  const packages = lock.packages ?? {};
  /** "debug/@scope/x" → ["debug", "@scope/x"]: path segments, with scoped names kept whole. */
  const segments = (key: string) => key.match(/(?:@[^/]+\/)?[^/]+/g) ?? [];
  const resolve = (from: string[], dep: string): string | undefined => {
    for (let i = from.length; i >= 0; i--) {
      const key = [...from.slice(0, i), dep].join("/");
      if (packages[key]) return key;
    }
    return undefined;
  };
  const nodes: Graph["nodes"] = new Map();
  for (const [key, value] of Object.entries(packages)) {
    const ident = typeof value[0] === "string" ? splitIdent(value[0]) : undefined;
    if (!ident) continue;
    const info = (value.find((v, i) => i > 0 && v && typeof v === "object") ?? {}) as Record<string, unknown>;
    const from = segments(key);
    nodes.set(key, { name: ident[0], version: ident[1], deps: depNames({ dependencies: info.dependencies, optionalDependencies: info.optionalDependencies }).map(([n]) => resolve(from, n)).filter((x): x is string => x !== undefined) });
  }
  const roots: string[] = [];
  for (const [path, ws] of Object.entries(lock.workspaces ?? {})) {
    const rootId = `workspace:${path}`;
    roots.push(rootId);
    // A workspace's own dependencies may be nested under its name ("@org/web/react") before the hoisted copy.
    const base = path === "" || typeof ws.name !== "string" ? [] : [ws.name];
    nodes.set(rootId, { name: path, version: "", deps: depNames(ws).map(([n]) => resolve(base, n)).filter((x): x is string => x !== undefined) });
  }
  return { roots, nodes };
}
