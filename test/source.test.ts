import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { githubRepo } from "../src/source.js";
import { type FakeRegistry, fakeRegistry, run } from "./helpers.js";

describe("githubRepo", () => {
  it("reads the forms package.json uses", () => {
    for (const url of ["git+https://github.com/o/r.git", "https://github.com/o/r", "git://github.com/o/r.git", "git+ssh://git@github.com/o/r.git", "git@github.com:o/r.git", "github:o/r", "o/r", "https://github.com/o/r.git#main"]) {
      assert.deepEqual(githubRepo(url), { owner: "o", name: "r" }, url);
    }
    assert.deepEqual(githubRepo({ type: "git", url: "https://github.com/o/mono.git", directory: "packages/x" }), { owner: "o", name: "mono", directory: "packages/x" });
    assert.equal(githubRepo("https://gitlab.com/o/r.git"), undefined);
    assert.equal(githubRepo(undefined), undefined);
  });
});

describe("--source (F10)", () => {
  let registry: FakeRegistry;
  let api: Server;
  let apiUrl = "";
  const trees: Record<string, string[]> = {
    "o/lib@aaaa111": ["package.json", "index.js", "lib/a.js"],
    "o/lib@bbbb222": ["package.json", "index.js", "lib/a.js"],
    "o/mono@cccc333": ["packages/x/index.js"],
    "o/built@dddd444": ["src/index.ts"],
  };
  before(async () => {
    api = createServer((req, res) => {
      const m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([^?]+)\?recursive=1$/.exec(req.url ?? "");
      const key = m ? `${m[1]}@${m[2]}` : "";
      if (key.startsWith("o/limited")) return res.writeHead(403).end("{}");
      const paths = trees[key];
      res.writeHead(paths ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(paths ? { tree: paths.map((path) => ({ path, type: "blob" })), truncated: false } : { message: "Not Found" }));
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const repo = (url: string, gitHead: string, directory?: string) => ({ gitHead, repository: directory ? { type: "git", url, directory } : url });
    registry = await fakeRegistry({
      lib: {
        "1.0.0": { files: { "index.js": "1", "lib/a.js": "1" }, manifest: repo("git+https://github.com/o/lib.git", "aaaa111") },
        "1.0.1": { files: { "index.js": "1", "lib/a.js": "1", "lib/injected.js": "1" }, manifest: repo("git+https://github.com/o/lib.git", "bbbb222") },
      },
      x: { "1.0.0": { files: { "index.js": "1" } }, "1.0.1": { files: { "index.js": "2" }, manifest: repo("https://github.com/o/mono", "cccc333", "packages/x") } },
      built: { "1.0.0": { files: { "dist/a.js": "1" } }, "1.0.1": { files: { "dist/a.js": "2", "dist/b.js": "1" }, manifest: repo("o/built", "dddd444") } },
      nohead: { "1.0.0": { files: { "a.js": "1" } }, "1.0.1": { files: { "a.js": "2" }, manifest: { repository: "o/nohead" } } },
      limited: { "1.0.0": { files: { "a.js": "1" } }, "1.0.1": { files: { "a.js": "2" }, manifest: repo("o/limited", "eeee555") } },
    });
  });
  after(async () => {
    await registry.close();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });
  const check = async (spec: string) => {
    const r = await run([spec, "--source", "--json", "--registry", registry.url, "--no-cache", "--fail-on", "never"], { env: { GITHUB_API_URL: apiUrl } });
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout).packages[0];
  };

  it("flags a published file that is new and isn't in the repository", async () => {
    const p = await check("lib@1.0.0..1.0.1");
    assert.deepEqual(p.source, { status: "compared", repo: "o/lib@bbbb222", missing: ["lib/injected.js"], newMissing: ["lib/injected.js"] });
    assert.equal(p.risk, "review");
    const text = await run(["lib@1.0.0..1.0.1", "--source", "--plain", "--registry", registry.url, "--no-cache"], { env: { GITHUB_API_URL: apiUrl } });
    assert.match(text.stdout, /source +1 new published file not in o\/lib@bbbb222: lib\/injected\.js +\(review\)/);
  });

  it("matches files inside a monorepo directory", async () => {
    assert.deepEqual((await check("x@1.0.0..1.0.1")).source, { status: "compared", repo: "o/mono@cccc333", missing: [] });
  });

  it("recognizes packages that publish build output", async () => {
    const p = await check("built@1.0.0..1.0.1");
    assert.equal(p.source.status, "built");
    assert.equal(p.risk, null);
  });

  it("explains when it can't compare", async () => {
    assert.match((await check("nohead@1.0.0..1.0.1")).source.reason, /gitHead/);
    assert.match((await check("limited@1.0.0..1.0.1")).source.reason, /rate limit.*GITHUB_TOKEN/);
  });

  it("shows the source result for clean packages in Markdown too", async () => {
    const r = await run(["x@1.0.0..1.0.1", "--source", "--markdown", "--registry", registry.url, "--no-cache"], { env: { GITHUB_API_URL: apiUrl } });
    assert.match(r.stdout, /✅ \*\*x\*\* 1\.0\.0 → 1\.0\.1: no new capabilities; provenance .*; source every published code file is in o\/mono@cccc333/);
  });

  it("validates against the schema", async () => {
    const { Ajv2020 } = await import("ajv/dist/2020.js");
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../../schema/report.schema.json", import.meta.url)), "utf8"));
    const validate = new Ajv2020({ allErrors: true, validateFormats: false }).compile(schema);
    const r = await run(["lib@1.0.0..1.0.1", "nohead@1.0.0..1.0.1", "--source", "--json", "--registry", registry.url, "--no-cache"], { env: { GITHUB_API_URL: apiUrl } });
    assert.ok(validate(JSON.parse(r.stdout)), JSON.stringify(validate.errors));
  });
});
