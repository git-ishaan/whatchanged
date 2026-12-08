import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { changedRanges, lockfileChanges } from "../src/lockfile/diff.js";
import { dependencyPaths } from "../src/lockfile/graph.js";
import { type Installed, type LockfileKind, parseLockfile } from "../src/lockfile/parse.js";
import { type FakeRegistry, fakeRegistry, run } from "./helpers.js";

const FIXTURES = fileURLToPath(new URL("../../test/fixtures/lockfiles/", import.meta.url));

/** Real lockfiles made by each package manager: debug 4.3.4 → 4.3.5, ms 2.1.3 added beside 2.1.2, @types/ms bumped, left-pad new. */
const FORMATS: { dir: string; file: string; kind: LockfileKind }[] = [
  { dir: "npm", file: "package-lock.json", kind: "npm" },
  { dir: "pnpm", file: "pnpm-lock.yaml", kind: "pnpm" },
  { dir: "yarn", file: "yarn.lock", kind: "yarn" },
  { dir: "berry", file: "yarn.lock", kind: "yarn" },
  { dir: "bun", file: "bun.lock", kind: "bun" },
];

const BEFORE = { "@types/ms": ["0.7.31"], debug: ["4.3.4"], ms: ["2.1.2"] };
const AFTER = { "@types/ms": ["0.7.34"], debug: ["4.3.5"], "left-pad": ["1.3.0"], ms: ["2.1.2", "2.1.3"] };
const EXPECTED = ["@types/ms 0.7.31..0.7.34", "debug 4.3.4..4.3.5", "left-pad (new)..1.3.0", "ms 2.1.2..2.1.3"];

const plain = (installed: Installed) => Object.fromEntries([...installed].sort(([a], [b]) => a.localeCompare(b)).map(([name, versions]) => [name, [...versions].sort()]));
const read = (dir: string, which: "before" | "after", file: string) => readFileSync(join(FIXTURES, dir, `${which}.${file}`), "utf8");
const show = (r: { name: string; from: string | null | undefined; to: string }) => `${r.name} ${r.from ?? "(new)"}..${r.to}`;

describe("lockfile parsers (A7)", () => {
  for (const f of FORMATS) {
    it(`reads ${f.dir} ${f.file}`, () => {
      assert.deepEqual(plain(parseLockfile(f.kind, read(f.dir, "before", f.file), f.file)), BEFORE);
      assert.deepEqual(plain(parseLockfile(f.kind, read(f.dir, "after", f.file), f.file)), AFTER);
    });
  }

  it("leaves out git, file and link dependencies", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app" },
        "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" },
        "node_modules/g": { version: "1.0.0", resolved: "git+ssh://git@github.com/x/g.git#abc" },
        "node_modules/l": { resolved: "packages/l", link: true },
        "node_modules/f": { version: "1.0.0", resolved: "file:../f" },
        "node_modules/alias": { name: "real-name", version: "2.0.0", resolved: "https://registry.npmjs.org/real-name/-/real-name-2.0.0.tgz" },
      },
    });
    assert.deepEqual(plain(parseLockfile("npm", lock, "package-lock.json")), { a: ["1.0.0"], "real-name": ["2.0.0"] });
  });

  it("reads pnpm lockfile versions 5 and 6 key formats, and skips git and directory entries", () => {
    const v5 = "lockfileVersion: 5.4\npackages:\n  /ms/2.1.3:\n    resolution: {integrity: sha512-x}\n  /@types/ms/0.7.34:\n    resolution: {integrity: sha512-y}\n  /debug/4.3.5_supports-color@8.1.1:\n    resolution: {integrity: sha512-z}\n";
    assert.deepEqual(plain(parseLockfile("pnpm", v5, "pnpm-lock.yaml")), { "@types/ms": ["0.7.34"], debug: ["4.3.5"], ms: ["2.1.3"] });
    const v6 =
      "lockfileVersion: '6.0'\npackages:\n  /ms@2.1.3:\n    resolution: {integrity: sha512-x}\n  /debug@4.3.5(supports-color@8.1.1):\n    resolution: {integrity: sha512-z}\n  /g@1.0.0:\n    resolution: {repo: https://github.com/x/g, commit: abc}\n  /local@1.0.0:\n    resolution: {type: directory, directory: ../local}\n";
    assert.deepEqual(plain(parseLockfile("pnpm", v6, "pnpm-lock.yaml")), { debug: ["4.3.5"], ms: ["2.1.3"] });
  });

  it("reads npm lockfile version 1", () => {
    const lock = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", resolved: "https://r/a.tgz", dependencies: { b: { version: "2.0.0" } } }, c: { version: "npm:d@3.0.0" } } });
    assert.deepEqual(plain(parseLockfile("npm", lock, "package-lock.json")), { a: ["1.0.0"], b: ["2.0.0"], d: ["3.0.0"] });
  });

  it("explains a lockfile it can't read", () => {
    assert.throws(() => parseLockfile("npm", "{ not json", "package-lock.json"), /Couldn't read package-lock\.json/);
  });
});

describe("dependency paths (SF4)", () => {
  const PACKAGE_JSON = JSON.stringify({ dependencies: { "@types/ms": "0.7.34", debug: "4.3.5", "left-pad": "1.3.0", ms: "2.1.3" } });
  for (const f of FORMATS) {
    it(`follows ${f.dir} ${f.file} from the project to each package`, () => {
      const via = dependencyPaths(f.kind, read(f.dir, "after", f.file), f.dir === "yarn" ? PACKAGE_JSON : undefined);
      assert.deepEqual(via("ms", "2.1.2"), ["debug"], "ms 2.1.2 is debug's own copy");
      assert.deepEqual(via("ms", "2.1.3"), []);
      assert.deepEqual(via("debug", "4.3.5"), []);
      assert.equal(via("nope", "1.0.0"), undefined);
    });
  }

  it("resolves npm nesting upward, through workspaces, and picks the shortest chain", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app", workspaces: ["packages/*"], dependencies: { express: "^4" } },
        "packages/web": { name: "web", dependencies: { react: "^18" } },
        "node_modules/web": { resolved: "packages/web", link: true },
        "node_modules/express": { version: "4.0.0", dependencies: { "body-parser": "^1" } },
        "node_modules/express/node_modules/body-parser": { version: "1.0.0", dependencies: { qs: "^6", bytes: "^3" } },
        "node_modules/qs": { version: "6.0.0" },
        "node_modules/react": { version: "18.0.0", dependencies: { "loose-envify": "^1" } },
        "node_modules/loose-envify": { version: "1.0.0", dependencies: { "js-tokens": "^4" } },
        "node_modules/js-tokens": { version: "4.0.0" },
        "node_modules/bytes": { version: "3.0.0" },
      },
    });
    const via = dependencyPaths("npm", lock);
    assert.deepEqual(via("qs", "6.0.0"), ["express", "body-parser"]);
    assert.deepEqual(via("js-tokens", "4.0.0"), ["react", "loose-envify"], "a workspace's dependencies count as direct");
    assert.deepEqual(via("react", "18.0.0"), []);
  });

  it("gives up quietly on a lockfile it can't follow", () => {
    assert.equal(dependencyPaths("npm", "{ not json")("a", "1.0.0"), undefined);
    assert.equal(dependencyPaths("yarn", read("yarn", "after", "yarn.lock"))("ms", "2.1.2"), undefined, "Yarn 1 needs package.json");
  });
});

describe("changedRanges", () => {
  it("pairs each new version with the closest earlier one, and marks new packages", () => {
    const before: Installed = new Map([["a", new Set(["1.0.0", "2.0.0"])], ["b", new Set(["5.0.0"])]]);
    const after: Installed = new Map([["a", new Set(["1.0.0", "2.1.0"])], ["b", new Set(["4.0.0"])], ["c", new Set(["1.0.0"])]]);
    assert.deepEqual(changedRanges(before, after).map(show), ["a 2.0.0..2.1.0", "b 5.0.0..4.0.0", "c (new)..1.0.0"]);
  });
});

describe("--lockfile-diff in a git repository (A7)", () => {
  let registry: FakeRegistry;
  const repos: string[] = [];
  before(async () => {
    const pkg = (code: string) => ({ files: { "index.js": code } });
    registry = await fakeRegistry({
      debug: { "4.3.4": pkg("module.exports = process.env.DEBUG;"), "4.3.5": pkg("module.exports = process.env.DEBUG;") },
      ms: { "2.1.2": pkg("module.exports = 1;"), "2.1.3": pkg("module.exports = 1;") },
      "@types/ms": { "0.7.31": pkg(""), "0.7.34": pkg("") },
      "left-pad": { "1.3.0": pkg('require("https");') },
    });
  });
  after(async () => {
    await registry.close();
    for (const r of repos) rmSync(r, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  function repoWith(f: (typeof FORMATS)[number], sub = ""): string {
    const repo = mkdtempSync(join(tmpdir(), `whatchanged-${f.dir}-`));
    repos.push(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "ci@example.com");
    git(repo, "config", "user.name", "ci");
    mkdirSync(join(repo, sub), { recursive: true });
    writeFileSync(join(repo, "README.md"), "x");
    copyFileSync(join(FIXTURES, f.dir, `before.${f.file}`), join(repo, sub, f.file));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "before");
    git(repo, "switch", "-qc", "update");
    copyFileSync(join(FIXTURES, f.dir, `after.${f.file}`), join(repo, sub, f.file));
    git(repo, "commit", "-qam", "after");
    return repo;
  }

  for (const f of FORMATS) {
    it(`finds every update in a ${f.dir} lockfile change`, async () => {
      const repo = repoWith(f, f.dir === "pnpm" ? "packages/app" : "");
      const changes = lockfileChanges(repo, "main..update");
      assert.deepEqual(changes.ranges.map(show), EXPECTED);

      const r = await run(["--lockfile-diff", "main..update", "--registry", registry.url, "--no-cache", "--plain"], { cwd: repo });
      assert.match(r.stdout, /whatchanged: 4 dependency updates/, r.stderr);
      assert.match(r.stdout, /\[!\] left-pad \(new\) -> 1\.3\.0 +new capabilities \(review\)/);
      assert.match(r.stdout, /\[ok\] debug 4\.3\.4 -> 4\.3\.5 +no new capabilities/);
      assert.match(r.stdout, /4 packages compared, 3 with no new capabilities, 1 to review\./);
      assert.equal(r.code, 1);

      // SF5: each update knows the lockfile line that records it, and SARIF results land there.
      const lockPath = f.dir === "pnpm" ? `packages/app/${f.file}` : f.file; // git paths use forward slashes on every OS
      const lines = readFileSync(join(repo, lockPath), "utf8").split("\n");
      for (const range of changes.ranges) {
        assert.equal(range.lockfile?.file, lockPath);
        assert.ok(lines[(range.lockfile?.line ?? 0) - 1]?.includes(range.to), `${f.dir} ${range.name}@${range.to}: line ${range.lockfile?.line}`);
      }
      assert.deepEqual(
        changes.ranges.map((x) => x.via),
        changes.ranges.map(() => (f.dir === "yarn" ? undefined : [])),
        "every update here is a direct dependency; Yarn 1 needs the package.json this repository doesn't have",
      );
      const sarif = JSON.parse((await run(["--lockfile-diff", "main..update", "--registry", registry.url, "--no-cache", "--sarif"], { cwd: repo })).stdout);
      const leftPad = changes.ranges.find((x) => x.name === "left-pad");
      assert.deepEqual(
        sarif.runs[0].results.map((x: { ruleId: string; locations: unknown[] }) => [x.ruleId, x.locations[0]]),
        [["network", { physicalLocation: { artifactLocation: { uri: lockPath, uriBaseId: "%SRCROOT%" }, region: { startLine: leftPad?.lockfile?.line } } }]],
      );
    });
  }

  it("says which direct dependency pulls in a transitive update (SF4)", async () => {
    const lock = (ms: string) =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies: { debug: "4.3.4" } }, "node_modules/debug": { version: "4.3.4", dependencies: { ms: "^2.1.2" } }, "node_modules/ms": { version: ms, resolved: `https://registry.npmjs.org/ms/-/ms-${ms}.tgz` } },
      });
    const repo = mkdtempSync(join(tmpdir(), "whatchanged-via-"));
    repos.push(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "ci@example.com");
    git(repo, "config", "user.name", "ci");
    writeFileSync(join(repo, "package-lock.json"), lock("2.1.2"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "before");
    writeFileSync(join(repo, "package-lock.json"), lock("2.1.3"));
    const r = await run(["--lockfile-diff", "main..", "--registry", registry.url, "--no-cache", "--plain"], { cwd: repo });
    assert.match(r.stdout, /\[ok\] ms 2\.1\.2 -> 2\.1\.3/, r.stderr);
    assert.match(r.stdout, /pulled in by +debug\n/);
    const md = (await run(["--lockfile-diff", "main..", "--registry", registry.url, "--no-cache", "--markdown"], { cwd: repo })).stdout;
    assert.match(md, /ms\*\* 2\.1\.2 → 2\.1\.3: no new capabilities; provenance [^;]+; via debug$/m);
    const json = JSON.parse((await run(["--lockfile-diff", "main..", "--registry", registry.url, "--no-cache", "--json"], { cwd: repo })).stdout);
    assert.deepEqual(json.packages[0].via, ["debug"]);
  });

  it("compares against the working tree when head is empty", () => {
    const repo = repoWith(FORMATS[0] as (typeof FORMATS)[number]);
    git(repo, "switch", "-q", "main");
    copyFileSync(join(FIXTURES, "npm", "after.package-lock.json"), join(repo, "package-lock.json"));
    assert.deepEqual(lockfileChanges(repo, "main..").ranges.map(show), EXPECTED);
  });

  it("says when nothing changed, and explains bad refs and missing repositories", async () => {
    const repo = repoWith(FORMATS[0] as (typeof FORMATS)[number]);
    const none = await run(["--lockfile-diff", "update..update", "--registry", registry.url], { cwd: repo });
    assert.equal(none.code, 0);
    assert.match(none.stdout, /No dependency changes\./);
    assert.match((await run(["--lockfile-diff", "nope..update"], { cwd: repo })).stderr, /fetch-depth: 0/);
    assert.match((await run(["--lockfile-diff", "main..HEAD"], { cwd: tmpdir() })).stderr, /needs a git repository/);
  });
});
