import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { entryChanges } from "../src/diff.js";
import type { Manifest } from "../src/registry.js";
import { scanVersion } from "../src/scan/index.js";
import { freshSignal, publishedAt, publisherSignals } from "../src/signals.js";
import { readTarball } from "../src/tar.js";
import { tarball } from "./helpers.js";

const manifest = (version: string, extra: Partial<Manifest> = {}): Manifest => ({ name: "p", version, dist: { tarball: "x" }, ...extra });
const user = (name: string, trusted = false) => ({ _npmUser: { name, ...(trusted ? { trustedPublisher: { id: "github" } } : {}) } });
const people = (...names: string[]) => names.map((name) => ({ name, email: `${name}@example.com` }));

describe("publisher signals (SF1)", () => {
  it("names a publisher who wasn't a maintainer of the old version (event-stream 3.3.5), as info", () => {
    const s = publisherSignals(manifest("3.3.4", { ...user("dominictarr"), maintainers: people("dominictarr") }), manifest("3.3.5", { ...user("right9ctrl"), maintainers: people("dominictarr", "right9ctrl") }));
    assert.deepEqual(s, [
      { kind: "publisher", risk: "info", message: "published by right9ctrl, who wasn't a maintainer of 3.3.4" },
      { kind: "maintainers", risk: "info", message: "maintainers added right9ctrl" },
    ]);
  });

  it("describes hand-overs, trusted publishing and provenance", () => {
    const team = { maintainers: people("ann", "bob") };
    const attested = { tarball: "x", attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } };
    const message = (a: Partial<Manifest>, b: Partial<Manifest>) => publisherSignals(manifest("1.0.0", a), manifest("1.0.1", b)).map((x) => x.message);
    assert.deepEqual(message({ ...user("ann"), ...team }, { ...user("bob"), ...team }), ["published by bob; 1.0.0 by ann"]);
    assert.deepEqual(message({ ...user("ann"), ...team }, { ...user("GitHub Actions", true), ...team }), ["published by GitHub Actions (trusted publishing); 1.0.0 by ann"]);
    assert.deepEqual(message({ ...user("GitHub Actions", true), ...team }, { ...user("ann"), ...team }), ["published by the account ann; 1.0.0 came from trusted publishing"]);
    assert.deepEqual(message({ ...user("colinmcd94"), maintainers: people("colinmcd94") }, { ...user("colinhacks"), maintainers: people("colinmcd94"), dist: attested }), [
      "published by colinhacks, who wasn't a maintainer of 1.0.0; built with provenance",
    ]);
  });

  it("never raises the risk on its own", () => {
    const s = publisherSignals(manifest("1.0.0", { ...user("GitHub Actions", true), maintainers: people("a") }), manifest("1.0.1", { ...user("mallory"), maintainers: people("mallory") }));
    assert.ok(s.every((x) => x.risk === "info"));
  });

  it("shortens long maintainer lists, reads old string maintainers, and says nothing without a publisher", () => {
    const many = people("a", "b", "c", "d", "e", "f", "g");
    assert.deepEqual(publisherSignals(manifest("1.0.0", { maintainers: many }), manifest("1.0.1", { maintainers: people("z") })), [
      { kind: "maintainers", risk: "info", message: "maintainers added z; removed a, b, c, d, e and 2 more" },
    ]);
    const s = publisherSignals(manifest("1.0.0", { ...user("ann"), maintainers: ["ann <ann@example.com>"] }), manifest("1.0.1", { ...user("ann"), maintainers: ["ann <ann@example.com>", "cat <c@example.com>"] }));
    assert.deepEqual(s, [{ kind: "maintainers", risk: "info", message: "maintainers added cat" }]);
    assert.deepEqual(publisherSignals(manifest("1.0.0"), manifest("1.0.1")), []);
  });
});

describe("fresh release (SF2)", () => {
  it("reads the publish time from npm's upload record, old and new formats", () => {
    assert.equal(publishedAt(manifest("1", { _npmOperationalInternal: { tmp: "tmp/zod_3.24.1_1733881213247_0.23674909104547393" } })), 1733881213247);
    assert.equal(publishedAt(manifest("1", { _npmOperationalInternal: { tmp: "tmp/event-stream-3.3.4.tgz_1468740248120_0.78" } })), 1468740248120);
    assert.equal(publishedAt(manifest("1")), undefined);
  });

  it("flags versions younger than the threshold; 0 turns it off", () => {
    const now = Date.UTC(2026, 11, 8, 12);
    const hoursAgo = (h: number) => now - h * 3_600_000;
    assert.deepEqual(freshSignal(hoursAgo(5), 72, now), { kind: "fresh-release", risk: "review", message: "published 5 hours ago (less than 72 hours)" });
    assert.equal(freshSignal(hoursAgo(1), 72, now)?.message, "published 1 hour ago (less than 72 hours)");
    assert.equal(freshSignal(now - 60_000, 72, now)?.message, "published 1 minute ago (less than 72 hours)");
    assert.equal(freshSignal(hoursAgo(50), 72, now)?.message, "published 2 days ago (less than 72 hours)");
    assert.equal(freshSignal(hoursAgo(72), 72, now), undefined);
    assert.equal(freshSignal(hoursAgo(1), 0, now), undefined);
    assert.equal(freshSignal(now + 60_000, 72, now)?.message, "published 0 minutes ago (less than 72 hours)", "clock skew counts as just published");
  });
});

describe("entry points (SF3)", () => {
  const scan = (pkg: Record<string, unknown>, files: Record<string, string> = {}) => scanVersion(readTarball(tarball({ "package.json": JSON.stringify({ name: "@s/tool", version: "1.0.0", ...pkg }), ...files }))).entries;

  it("reads main, bin, nested exports and the file each install script runs", () => {
    const entries = scan(
      {
        main: "./lib/index.js",
        bin: "cli.js",
        exports: { ".": { import: "./esm/index.mjs", require: ["./cjs/index.js"] }, "./internal/*": null },
        scripts: { postinstall: "node ./scripts/setup.js --quiet", preinstall: "node-gyp rebuild", test: "node test.js" },
      },
      { "scripts/setup.js": "console.log(1)" },
    );
    assert.deepEqual(Object.keys(entries).sort(), ['bin.tool', 'exports["."].import', 'exports["."].require[0]', 'exports["./internal/*"]', "main", "postinstall"]);
    assert.equal(entries.main?.target, "lib/index.js");
    assert.equal(entries["bin.tool"]?.target, "cli.js");
    assert.equal(entries['exports["./internal/*"]']?.target, null);
    assert.equal(entries.postinstall?.target, "scripts/setup.js");
    assert.match(entries.postinstall?.hash ?? "", /^[0-9a-f]{16}$/);
  });

  it("treats a conditions-only exports object, and a string, as the package root", () => {
    assert.deepEqual(Object.keys(scan({ exports: { import: "./a.mjs", default: "./a.js" } })), ['exports["."].import', 'exports["."].default']);
    assert.deepEqual(scan({ exports: "./a.js" }), { 'exports["."]': { target: "a.js" } });
  });

  it("reports entries added, removed and retargeted, and install scripts whose file changed", () => {
    const before = scan({ main: "a.js", bin: { old: "o.js" }, scripts: { postinstall: "node setup.js" } }, { "setup.js": "1" });
    const after = scan({ main: "b.js", bin: { new: "n.js" }, scripts: { postinstall: "node setup.js" } }, { "setup.js": "2" });
    assert.deepEqual(entryChanges(before, after), [
      { entry: "bin.new", from: null, to: "n.js" },
      { entry: "bin.old", from: "o.js", to: null },
      { entry: "main", from: "a.js", to: "b.js" },
      { entry: "postinstall", from: "setup.js", to: "setup.js", contentChanged: true },
    ]);
    assert.deepEqual(entryChanges(before, before), []);
  });
});
