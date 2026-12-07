import { createHash } from "node:crypto";
import type { Entry, Fact, Unscanned, VersionScan } from "../model.js";
import { scanJs } from "./js.js";

/** Lifecycle scripts npm runs when a package is installed from the registry. (`prepare` only runs for git installs.) */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
/** Dependencies that download or build native code at install time. */
const NATIVE_TOOLING = ["node-gyp", "node-gyp-build", "prebuild-install", "node-pre-gyp", "@mapbox/node-pre-gyp", "cmake-js", "bindings"];
const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const TYPES_ONLY = /\.d\.[cm]?ts$/;

/** Every capability fact in one published version. Never runs any of the package's code. */
export function scanVersion(files: ReadonlyMap<string, Buffer>): VersionScan {
  const facts: Fact[] = [];
  const unscanned: Unscanned[] = [];
  const minified: string[] = [];

  for (const [path, body] of files) {
    if (path.endsWith(".node")) facts.push({ capability: "native", detail: `native addon ${path}`, file: path, line: 1 });
    if (path === "binding.gyp" || path.endsWith("/binding.gyp")) facts.push({ capability: "native", detail: `build file ${path}`, file: path, line: 1 });
    if (!CODE.test(path) || TYPES_ONLY.test(path)) continue;
    const text = body.toString("utf8");
    if (looksMinified(text)) minified.push(path);
    const result = scanJs(path, text);
    if (result.ok) facts.push(...result.facts);
    else unscanned.push({ file: path, reason: result.reason });
  }

  const manifest = files.get("package.json");
  let pkg: PackageJson | undefined;
  if (!manifest) unscanned.push({ file: "package.json", reason: "missing from the package" });
  else pkg = manifestFacts(manifest.toString("utf8"), files.has("binding.gyp"), facts, unscanned);

  facts.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { facts, unscanned, files: files.size, minified: minified.sort(), entries: pkg ? entryPoints(pkg, files) : {} };
}

interface PackageJson {
  name?: unknown;
  main?: unknown;
  bin?: unknown;
  exports?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  gypfile?: unknown;
}

function manifestFacts(text: string, hasBindingGyp: boolean, facts: Fact[], unscanned: Unscanned[]): PackageJson | undefined {
  let pkg: PackageJson;
  try {
    pkg = JSON.parse(text);
    if (typeof pkg !== "object" || pkg === null) throw new Error("not an object");
  } catch (err) {
    unscanned.push({ file: "package.json", reason: `invalid JSON: ${(err as Error).message}` });
    return undefined;
  }
  const lineOf = (needle: string) => {
    const i = text.indexOf(needle);
    return i === -1 ? 1 : text.slice(0, i).split("\n").length;
  };
  const scripts = pkg.scripts ?? {};
  for (const name of INSTALL_SCRIPTS) {
    const command = scripts[name];
    if (typeof command === "string" && command.trim() !== "") {
      facts.push({ capability: "install-script", detail: `${name}: ${command.trim()}`, file: "package.json", line: lineOf(`"${name}"`) });
    }
  }
  // npm runs `node-gyp rebuild` itself when there's a binding.gyp and no install script.
  if (hasBindingGyp && typeof scripts.install !== "string" && typeof scripts.preinstall !== "string" && pkg.gypfile !== false) {
    facts.push({ capability: "install-script", detail: "install: node-gyp rebuild (implicit, binding.gyp)", file: "binding.gyp", line: 1 });
  }
  const deps = { ...pkg.optionalDependencies, ...pkg.dependencies };
  for (const name of NATIVE_TOOLING) {
    if (name in deps) facts.push({ capability: "native", detail: `depends on ${name}`, file: "package.json", line: lineOf(`"${name}"`) });
  }
  return pkg;
}

/** SF3: what runs when the package is imported, executed or installed. */
function entryPoints(pkg: PackageJson, files: ReadonlyMap<string, Buffer>): Record<string, Entry> {
  const out: Record<string, Entry> = {};
  const norm = (p: string) => p.trim().replace(/^\.\//, "");
  if (typeof pkg.main === "string") out.main = { target: norm(pkg.main) };
  if (typeof pkg.bin === "string" && typeof pkg.name === "string") out[`bin.${pkg.name.replace(/^@[^/]+\//, "")}`] = { target: norm(pkg.bin) };
  else if (pkg.bin && typeof pkg.bin === "object") for (const [cmd, target] of Object.entries(pkg.bin)) if (typeof target === "string") out[`bin.${cmd}`] = { target: norm(target) };

  const walk = (key: string, value: unknown) => {
    if (typeof value === "string") out[key] = { target: norm(value) };
    else if (value === null) out[key] = { target: null };
    else if (Array.isArray(value)) value.forEach((v, i) => walk(`${key}[${i}]`, v));
    else if (typeof value === "object") for (const [condition, v] of Object.entries(value as object)) walk(`${key}.${condition}`, v);
  };
  const exp = pkg.exports;
  // An exports object without "." keys is a set of conditions for the package root.
  const subpaths = exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith(".")) ? (exp as Record<string, unknown>) : { ".": exp };
  if (exp !== undefined) for (const [subpath, v] of Object.entries(subpaths)) walk(`exports[${JSON.stringify(subpath)}]`, v);

  // The file an install script runs: the first word of the command that names a file in the package ("node install.js").
  for (const name of INSTALL_SCRIPTS) {
    const command = pkg.scripts?.[name];
    if (typeof command !== "string") continue;
    const file = command.split(/\s+/).map((t) => norm(t.replace(/^["']|["';]$/g, ""))).find((t) => files.has(t));
    const body = file === undefined ? undefined : files.get(file);
    if (file !== undefined && body) out[name] = { target: file, hash: createHash("sha256").update(body).digest("hex").slice(0, 16) };
  }
  return out;
}

/** A bundle or minified file: very long lines rather than ordinary source. */
function looksMinified(text: string): boolean {
  if (text.length < 2000) return false;
  const lines = text.split("\n");
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  return longest > 5000 || text.length / lines.length > 300;
}
