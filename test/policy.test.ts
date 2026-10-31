import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { allowedFor, parsePolicy } from "../src/policy.js";
import { type FakeRegistry, fakeRegistry, run } from "./helpers.js";

const FIXTURES = fileURLToPath(new URL("../../test/fixtures/lockfiles/npm/", import.meta.url));

describe("policy file", () => {
  it("parses allow lists and matches exact names, scopes and *", () => {
    const policy = parsePolicy("allow:\n  undici: [network]\n  '@img/*': [native]\n  '*': [url]\n", "test");
    assert.deepEqual([...allowedFor(policy, "undici")].sort(), ["network", "url"]);
    assert.deepEqual([...allowedFor(policy, "@img/sharp-darwin-arm64")].sort(), ["native", "url"]);
    assert.deepEqual([...allowedFor(policy, "undici-types")], ["url"]);
    assert.deepEqual([...allowedFor(undefined, "x")], []);
    assert.deepEqual(parsePolicy("", "empty").allow, []);
  });

  it("explains mistakes", () => {
    assert.throws(() => parsePolicy("allow:\n  undici: [netwrok]\n", "p.yml"), /"netwrok" in allow\.undici \(p\.yml\) isn't a capability\. Use: network/);
    assert.throws(() => parsePolicy("allow:\n  undici: network\n", "p.yml"), /should be a list/);
    assert.throws(() => parsePolicy("ignore: [x]\n", "p.yml"), /unknown key ignore/);
    assert.throws(() => parsePolicy("allow: [\n", "p.yml"), /isn't valid YAML/);
  });
});

describe("policy in use", () => {
  let registry: FakeRegistry;
  const dirs: string[] = [];
  before(async () => {
    const pkg = (code: string) => ({ files: { "index.js": code } });
    registry = await fakeRegistry({
      fetcher: { "1.0.0": pkg("module.exports = 1;"), "1.0.1": pkg('const { request } = require("undici");\nmodule.exports = request;') },
      debug: { "4.3.4": pkg("1"), "4.3.5": pkg("1") },
      ms: { "2.1.2": pkg("1"), "2.1.3": pkg("1") },
      "@types/ms": { "0.7.31": pkg(""), "0.7.34": pkg("") },
      "left-pad": { "1.3.0": pkg('require("child_process");') },
    });
  });
  after(async () => {
    await registry.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const temp = () => {
    const d = mkdtempSync(join(tmpdir(), "whatchanged-policy-"));
    dirs.push(d);
    return d;
  };

  it("--config marks allowed changes and keeps the verdict clean", async () => {
    const dir = temp();
    writeFileSync(join(dir, "policy.yml"), "allow:\n  fetcher: [network]\n");
    const r = await run(["fetcher@1.0.0..1.0.1", "--config", join(dir, "policy.yml"), "--registry", registry.url, "--no-cache", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const p = JSON.parse(r.stdout).packages[0];
    assert.equal(p.verdict, "no-new-capabilities");
    assert.deepEqual(p.added.map((c: { detail: string; risk: string; allowed?: boolean }) => [c.detail, c.risk, c.allowed]), [["undici", "info", true]]);
    const text = await run(["fetcher@1.0.0..1.0.1", "--config", join(dir, "policy.yml"), "--registry", registry.url, "--no-cache", "--plain"]);
    assert.match(text.stdout, /\+ network +index\.js:1 +undici \(allowed by policy\) +\(info\)/);
  });

  it("reads .whatchanged.yml from the working folder", async () => {
    const dir = temp();
    writeFileSync(join(dir, ".whatchanged.yml"), "allow:\n  fetcher: [network]\n");
    assert.equal((await run(["fetcher@1.0.0..1.0.1", "--registry", registry.url, "--no-cache", "--quiet"], { cwd: dir })).code, 0);
    writeFileSync(join(dir, ".whatchanged.yml"), "allow:\n  fetcher: [netwrok]\n");
    const bad = await run(["fetcher@1.0.0..1.0.1", "--registry", registry.url, "--no-cache"], { cwd: dir });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /isn't a capability/);
  });

  /** A repo whose base branch optionally has a policy; the update branch bumps the lockfile and optionally adds one. */
  function repo(opts: { basePolicy?: string; headPolicy?: string }): string {
    const dir = temp();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "ci@example.com");
    git("config", "user.name", "ci");
    copyFileSync(join(FIXTURES, "before.package-lock.json"), join(dir, "package-lock.json"));
    if (opts.basePolicy) writeFileSync(join(dir, ".whatchanged.yml"), opts.basePolicy);
    git("add", "-A");
    git("commit", "-qm", "base");
    git("switch", "-qc", "update");
    copyFileSync(join(FIXTURES, "after.package-lock.json"), join(dir, "package-lock.json"));
    if (opts.headPolicy) writeFileSync(join(dir, ".whatchanged.yml"), opts.headPolicy);
    git("add", "-A");
    git("commit", "-qm", "update");
    return dir;
  }
  const lockfileRun = (cwd: string) => run(["--lockfile-diff", "main..update", "--registry", registry.url, "--no-cache", "--plain"], { cwd });

  it("in lockfile mode, uses the policy committed on the base branch", async () => {
    const r = await lockfileRun(repo({ basePolicy: "allow:\n  left-pad: [process]\n" }));
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /\[ok\] left-pad \(new\) -> 1\.3\.0 +no new capabilities/);
    assert.match(r.stdout, /child_process \(allowed by policy\)/);
  });

  it("ignores a policy the pull request adds or loosens itself", async () => {
    const added = await lockfileRun(repo({ headPolicy: "allow:\n  '*': [process]\n" }));
    assert.equal(added.code, 1);
    assert.match(added.stdout, /\[!\] left-pad \(new\) -> 1\.3\.0 +new capabilities \(high\)/);
    const loosened = await lockfileRun(repo({ basePolicy: "allow:\n  debug: [env]\n", headPolicy: "allow:\n  '*': [process]\n" }));
    assert.equal(loosened.code, 1);
  });
});
