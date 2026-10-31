import type { SourceCheck } from "./model.js";
import type { Manifest } from "./registry.js";

const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const TYPES_ONLY = /\.d\.[cm]?ts$/;
/** Below this share of published code files found in the repository, the package ships build output and can't be compared file by file. */
const MIN_MATCH = 0.5;

export interface SourceOptions {
  /** GitHub REST API root, e.g. https://api.github.com. */
  api: string;
  /** Optional token; without one GitHub allows 60 requests an hour. */
  token?: string;
  fetch?: typeof fetch;
}

/**
 * Compares the files a version publishes with its repository at the commit it was published from (`gitHead`).
 * Published code that isn't in the source was added at publish time: by a build step, or by someone else.
 */
export async function checkSource(manifest: Manifest, published: ReadonlySet<string>, opts: SourceOptions): Promise<SourceCheck> {
  if (!manifest.gitHead) return { status: "unavailable", reason: "this version doesn't record the commit it was published from (gitHead)", missing: [] };
  const repo = githubRepo(manifest.repository);
  if (!repo) return { status: "unavailable", reason: "the repository isn't on GitHub", missing: [] };
  const where = `${repo.owner}/${repo.name}@${manifest.gitHead.slice(0, 7)}`;
  let tree: { tree?: { path: string; type: string }[]; truncated?: boolean };
  try {
    const res = await (opts.fetch ?? fetch)(`${opts.api.replace(/\/+$/, "")}/repos/${repo.owner}/${repo.name}/git/trees/${manifest.gitHead}?recursive=1`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "whatchanged", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 404 || res.status === 422) return { status: "unavailable", reason: `commit ${manifest.gitHead.slice(0, 7)} isn't in ${repo.owner}/${repo.name} (deleted, force-pushed or private)`, repo: where, missing: [] };
    if (res.status === 403 || res.status === 429) return { status: "unavailable", reason: "GitHub API rate limit reached; set GITHUB_TOKEN to raise it", repo: where, missing: [] };
    if (!res.ok) return { status: "unavailable", reason: `GitHub answered ${res.status}`, repo: where, missing: [] };
    tree = (await res.json()) as typeof tree;
  } catch (err) {
    return { status: "unavailable", reason: `couldn't reach GitHub: ${(err as Error).message}`, repo: where, missing: [] };
  }
  if (tree.truncated) return { status: "unavailable", reason: "the repository is too large for GitHub to list in one request", repo: where, missing: [] };

  const prefix = repo.directory ? `${repo.directory.replace(/^\.?\/+|\/+$/g, "")}/` : "";
  const inSource = new Set((tree.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path));
  const code = [...published].filter((p) => CODE.test(p) && !TYPES_ONLY.test(p));
  if (code.length === 0) return { status: "compared", repo: where, missing: [] };
  const missing = code.filter((p) => !inSource.has(prefix + p)).sort();
  if ((code.length - missing.length) / code.length < MIN_MATCH) {
    return { status: "built", reason: `${missing.length} of ${code.length} published code files are build output, so files can't be matched one by one`, repo: where, missing: [] };
  }
  return { status: "compared", repo: where, missing };
}

/** "git+https://github.com/o/r.git", "github:o/r", "o/r", { url, directory } → owner, name, directory. */
export function githubRepo(field: Manifest["repository"]): { owner: string; name: string; directory?: string } | undefined {
  const url = typeof field === "string" ? field : field?.url;
  if (!url) return undefined;
  const m = /^(?:github:|(?:git\+)?(?:https?|git|ssh):\/\/(?:git@)?github\.com[/:]|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#.*)?\/?$/.exec(url.trim());
  if (!m || (!url.includes("github") && /[:@]/.test(url))) return undefined;
  const directory = typeof field === "object" ? field.directory : undefined;
  return { owner: m[1] as string, name: m[2] as string, ...(directory ? { directory } : {}) };
}
