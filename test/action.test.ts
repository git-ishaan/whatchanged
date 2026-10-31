import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type FakeRegistry, fakeRegistry } from "./helpers.js";

const ACTION = fileURLToPath(new URL("../../action/run.mjs", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../../test/fixtures/lockfiles/npm/", import.meta.url));

interface Comment {
  id: number;
  body: string;
}

/** Just enough of the GitHub REST API: list, create and edit issue comments. */
async function fakeGitHub() {
  const comments: Comment[] = [];
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && /\/issues\/7\/comments/.test(req.url ?? "")) return json(200, comments);
      if (req.method === "POST" && /\/issues\/7\/comments$/.test(req.url ?? "")) {
        const c = { id: 100 + comments.length, body: JSON.parse(raw).body };
        comments.push(c);
        return json(201, c);
      }
      const edit = /\/issues\/comments\/(\d+)$/.exec(req.url ?? "");
      if (req.method === "PATCH" && edit) {
        const c = comments.find((x) => x.id === Number(edit[1]));
        if (!c) return json(404, {});
        c.body = JSON.parse(raw).body;
        return json(200, c);
      }
      json(404, { message: "not mocked" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, comments, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("GitHub Action (A8)", () => {
  let registry: FakeRegistry;
  let gh: Awaited<ReturnType<typeof fakeGitHub>>;
  let repo: string;
  let base: string;
  let head: string;
  before(async () => {
    const pkg = (code: string) => ({ files: { "index.js": code } });
    registry = await fakeRegistry({
      debug: { "4.3.4": pkg("1"), "4.3.5": pkg("1") },
      ms: { "2.1.2": pkg("1"), "2.1.3": pkg("1") },
      "@types/ms": { "0.7.31": pkg(""), "0.7.34": pkg("") },
      "left-pad": { "1.3.0": pkg('require("child_process");') },
    });
    gh = await fakeGitHub();
    repo = mkdtempSync(join(tmpdir(), "whatchanged-action-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "ci@example.com");
    git("config", "user.name", "ci");
    copyFileSync(join(FIXTURES, "before.package-lock.json"), join(repo, "package-lock.json"));
    git("add", "-A");
    git("commit", "-qm", "before");
    base = git("rev-parse", "HEAD");
    copyFileSync(join(FIXTURES, "after.package-lock.json"), join(repo, "package-lock.json"));
    git("commit", "-qam", "bump");
    head = git("rev-parse", "HEAD");
  });
  after(async () => {
    await registry.close();
    await gh.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(join(repo, "..", "whatchanged-action-cache"), { recursive: true, force: true });
  });

  function runAction(extra: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string; outputs: string }> {
    const event = join(repo, "..", `event-${Date.now()}.json`);
    const outputs = join(repo, "..", `outputs-${Date.now()}.txt`);
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, base: { sha: base }, head: { sha: head } } }));
    writeFileSync(outputs, "");
    // Inherit the environment (Windows needs SystemRoot and friends for git), but never CI's real step summary.
    const env = {
      ...process.env,
      GITHUB_STEP_SUMMARY: "",
      GITHUB_EVENT_PATH: event,
      GITHUB_WORKSPACE: repo,
      GITHUB_REPOSITORY: "owner/app",
      GITHUB_API_URL: gh.url,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_RUN_ID: "1",
      GITHUB_TOKEN: "test-token",
      GITHUB_OUTPUT: outputs,
      INPUT_REGISTRY: registry.url,
      INPUT_FAIL_ON: "never",
      WHATCHANGED_CACHE: join(repo, "..", "whatchanged-action-cache"),
      ...extra,
    };
    return new Promise((resolve) => {
      execFile(process.execPath, [ACTION], { env, cwd: repo }, (err, stdout, stderr) => {
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, outputs: readFileSync(outputs, "utf8") });
        rmSync(event, { force: true });
        rmSync(outputs, { force: true });
      });
    });
  }

  it("posts one comment, then edits it on every re-run", async () => {
    const first = await runAction();
    assert.equal(first.code, 0, first.stderr);
    assert.equal(gh.comments.length, 1);
    assert.match(gh.comments[0]?.body ?? "", /^<!-- whatchanged:summary -->\n### whatchanged: 4 dependency updates/);
    assert.match(gh.comments[0]?.body ?? "", /⚠️ \*\*left-pad\*\* \(new\) → 1\.3\.0: new capabilities \(high\)/);
    assert.match(first.outputs, /packages=4\nflagged=1\nrisk=high/);

    const second = await runAction();
    const third = await runAction();
    assert.equal(second.code, 0, second.stderr);
    assert.equal(third.code, 0, third.stderr);
    assert.equal(gh.comments.length, 1, "re-runs must not add comments");
    assert.equal(gh.calls.filter((c) => c.startsWith("POST")).length, 1);
    assert.equal(gh.calls.filter((c) => c.startsWith("PATCH")).length, 2);
  });

  it("fails the job at the fail-on level", async () => {
    const r = await runAction({ INPUT_FAIL_ON: "high", INPUT_COMMENT: "false" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /::error title=whatchanged::1 dependency update\(s\) at high risk or above: left-pad@1\.3\.0/);
  });
});
