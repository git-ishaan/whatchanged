// GitHub Action for whatchanged. Uses only Node built-ins, git and the GitHub REST API.
// Compares every package a pull request's lockfile changes update, and keeps one comment up to date.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderMarkdown } from "../dist/src/index.js";

const MARKER = "<!-- whatchanged:summary -->";
const BIN = fileURLToPath(new URL("../dist/src/bin.js", import.meta.url));
const input = (name) => (process.env[`INPUT_${name}`] ?? "").trim();
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
const pr = event.pull_request;

const base = input("BASE") || pr?.base?.sha;
const head = input("HEAD") || pr?.head?.sha || "HEAD";
if (!base) fail("No base commit: this isn't a pull_request event. Set the `base` input (for example `base: main`).");
ensureCommits([base, head]);

const args = ["--lockfile-diff", `${base}..${head}`, "--json", "--fail-on", "never"];
if (input("LOCKFILE")) args.push("--lockfile", input("LOCKFILE"));
if (input("REGISTRY")) args.push("--registry", input("REGISTRY"));
if (input("FRESH_HOURS")) args.push("--fresh-hours", input("FRESH_HOURS"));
// The workflow token lifts GitHub's 60-requests-an-hour limit for reading public repository trees.
if (input("SOURCE") === "true") args.push("--source");
let report;
try {
  report = JSON.parse(execFileSync(process.execPath, [BIN, ...args], { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }));
} catch (err) {
  fail(String(err.stderr || err.message).trim());
}

const flagged = report.packages.filter((p) => p.risk === "review" || p.risk === "high");
const highest = report.packages.some((p) => p.risk === "high") ? "high" : flagged.length > 0 ? "review" : report.packages.some((p) => p.risk === "info") ? "info" : "none";
output("packages", String(report.packages.length));
output("flagged", String(flagged.length));
output("risk", highest);
const markdown = renderMarkdown(report);
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);

if (pr) {
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
  const api = github(owner, repo);
  if (input("COMMENT") !== "false") await upsertComment(api, pr.number, report, markdown);
  if (input("LABEL")) await syncLabel(api, pr.number, input("LABEL"), report);
}

const failOn = input("FAIL_ON") || "high";
const rank = { info: 0, review: 1, high: 2 };
if (failOn !== "never" && !(failOn in rank)) fail("`fail-on` must be one of info, review, high, never.");
const failing = report.packages.filter((p) => p.risk && rank[p.risk] >= rank[failOn]);
if (failOn !== "never" && failing.length > 0) fail(`${failing.length} dependency update(s) at ${failOn} risk or above: ${failing.map((p) => `${p.name}@${p.to}`).join(", ")}.`);

/** One comment per pull request, edited on every run. Nothing is posted until there's a lockfile change to report. */
async function upsertComment(api, number, report, markdown) {
  const run = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const body = `${MARKER}\n${markdown}\n\n<sub>[whatchanged run](${run}), updated on every push. Package code is read, never run.</sub>\n`;
  const comments = await paginate(api, `/issues/${number}/comments?per_page=100`);
  const mine = comments.find((c) => c.body?.includes(MARKER));
  if (mine) {
    await api(`/issues/comments/${mine.id}`, { method: "PATCH", body: { body } });
    console.log(`whatchanged: updated comment ${mine.id}.`);
  } else if (report.packages.length > 0 || report.skipped.length > 0) {
    await api(`/issues/${number}/comments`, { method: "POST", body: { body } });
    console.log("whatchanged: posted a comment.");
  }
}

/** The label goes on when every update has no new capabilities, and comes off when a later push changes that. */
async function syncLabel(api, number, label, report) {
  const clean = report.packages.length > 0 && report.skipped.length === 0 && report.packages.every((p) => p.verdict === "no-new-capabilities");
  if (clean) {
    await api(`/issues/${number}/labels`, { method: "POST", body: { labels: [label] } });
    console.log(`whatchanged: labeled ${label}.`);
  } else {
    // 404 means the label wasn't on the pull request.
    await api(`/issues/${number}/labels/${encodeURIComponent(label)}`, { method: "DELETE", allow404: true });
  }
}

/** actions/checkout fetches one commit by default; fetch the two being compared if they're missing. */
function ensureCommits(refs) {
  const missing = refs.filter((ref) => {
    try {
      execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], { cwd: workspace, stdio: "ignore" });
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length === 0) return;
  try {
    execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", ...missing], { cwd: workspace, stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    fail(`Couldn't fetch ${missing.join(", ")}: ${String(err.stderr || err.message).trim()}. Check out with \`fetch-depth: 0\`.`);
  }
}

function github(owner, repo) {
  const root = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${owner}/${repo}`;
  return async (path, { method = "GET", body, allow404 = false } = {}) => {
    const res = await fetch(root + path, {
      method,
      headers: {
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (allow404 && res.status === 404) return undefined;
    if (!res.ok) {
      const hint = res.status === 403 ? " Add `permissions: pull-requests: write` to the workflow (pull requests from forks get a read-only token)." : "";
      fail(`GitHub API ${method} ${path} failed: ${res.status} ${await res.text()}${hint}`);
    }
    return res.status === 204 ? undefined : { data: await res.json(), link: res.headers.get("link") ?? "" };
  };
}

async function paginate(api, path) {
  const items = [];
  let next = path;
  while (next) {
    const res = await api(next);
    items.push(...res.data);
    const m = /<[^>]*\/repos\/[^/]+\/[^/]+(\/[^>]+)>;\s*rel="next"/.exec(res.link);
    next = m ? m[1] : undefined;
  }
  return items;
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function fail(message) {
  console.error(`::error title=whatchanged::${message}`);
  process.exit(1);
}
