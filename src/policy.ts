import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { CAPABILITIES, type Capability } from "./model.js";

const POLICY_FILE = ".whatchanged.yml";

/**
 * Capabilities each package is expected to have. Changes to an allowed capability are still listed,
 * marked as allowed and rated info, so they don't flip the verdict.
 *
 *   allow:
 *     undici: [network]
 *     "@img/*": [native]
 */
export interface Policy {
  allow: { pattern: string; capabilities: Set<Capability> }[];
  source: string;
}

export class PolicyError extends Error {
  override name = "PolicyError";
}

export function parsePolicy(text: string, source: string): Policy {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new PolicyError(`${source} isn't valid YAML: ${(err as Error).message}`);
  }
  if (raw === null || raw === undefined) return { allow: [], source };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new PolicyError(`${source} should be a mapping with an "allow" key.`);
  const unknownKeys = Object.keys(raw).filter((k) => k !== "allow");
  if (unknownKeys.length > 0) throw new PolicyError(`${source} has unknown key${unknownKeys.length > 1 ? "s" : ""} ${unknownKeys.join(", ")}. Only "allow" is supported.`);
  const allow = (raw as { allow?: unknown }).allow ?? {};
  if (typeof allow !== "object" || allow === null || Array.isArray(allow)) throw new PolicyError(`"allow" in ${source} should map package names to lists of capabilities.`);
  const entries: Policy["allow"] = [];
  for (const [pattern, list] of Object.entries(allow)) {
    if (!Array.isArray(list)) throw new PolicyError(`"allow.${pattern}" in ${source} should be a list, for example [network].`);
    const capabilities = new Set<Capability>();
    for (const item of list) {
      if (!(CAPABILITIES as readonly unknown[]).includes(item)) throw new PolicyError(`"${String(item)}" in allow.${pattern} (${source}) isn't a capability. Use: ${CAPABILITIES.join(", ")}.`);
      capabilities.add(item as Capability);
    }
    entries.push({ pattern, capabilities });
  }
  return { allow: entries, source };
}

/** What `name` is allowed to do: exact names, "@scope/*" and "*" patterns all add up. */
export function allowedFor(policy: Policy | undefined, name: string): Set<Capability> {
  const out = new Set<Capability>();
  for (const entry of policy?.allow ?? []) {
    const matches = entry.pattern.endsWith("*") ? name.startsWith(entry.pattern.slice(0, -1)) : name === entry.pattern;
    if (matches) for (const c of entry.capabilities) out.add(c);
  }
  return out;
}

export function readPolicyFile(path: string): Policy {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new PolicyError(`Couldn't read ${path}: ${(err as Error).message}`);
  }
  return parsePolicy(text, path);
}

/** The policy in the working folder, if there is one. */
export function localPolicy(cwd: string): Policy | undefined {
  try {
    return parsePolicy(readFileSync(`${cwd}/${POLICY_FILE}`, "utf8"), POLICY_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * The policy as committed at `ref`, read from the repository root. Lockfile mode uses the base ref,
 * so a pull request can't loosen its own check by adding or editing the policy.
 */
export function policyAt(cwd: string, ref: string): Policy | undefined {
  let text: string;
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    text = execFileSync("git", ["show", `${ref}:${POLICY_FILE}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
  return parsePolicy(text, `${POLICY_FILE} at ${ref}`);
}
