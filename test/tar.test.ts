import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { DEFAULT_LIMITS, readTarball, TarError } from "../src/tar.js";
import { tar, tarball } from "./helpers.js";

/** A PAX record: "<length> key=value\n", where length counts itself. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let length = rest.length + 1;
  while (String(length).length + rest.length !== length) length++;
  return `${length}${rest}`;
}

describe("readTarball", () => {
  it("reads files and strips the package/ folder", () => {
    const files = readTarball(tarball({ "package.json": "{}", "lib/index.js": "module.exports = 1" }));
    assert.deepEqual([...files.keys()].sort(), ["lib/index.js", "package.json"]);
    assert.equal(files.get("lib/index.js")?.toString(), "module.exports = 1");
  });

  // A4: path traversal is rejected, for every way of spelling it.
  for (const name of ["package/../../etc/passwd", "../evil.js", "/etc/passwd", "package/lib/../../../x", "C:\\Windows\\x.js", "package\\..\\..\\x.js"]) {
    it(`rejects the entry ${JSON.stringify(name)}`, () => {
      assert.throws(() => readTarball(gzipSync(tar([{ name, body: "x" }]))), TarError);
    });
  }

  it("rejects a traversal path hidden in a PAX header", () => {
    const archive = gzipSync(tar([{ name: "PaxHeader", type: "x", body: paxRecord("path", "package/../../evil.js") }, { name: "package/ok.js", body: "x" }]));
    assert.throws(() => readTarball(archive), /leaves the package folder/);
  });

  it("uses PAX and GNU long names", () => {
    const long = `package/${"d/".repeat(60)}file.js`;
    const record = paxRecord("path", long);
    const files = readTarball(
      gzipSync(
        tar([
          { name: "PaxHeader", type: "x", body: record },
          { name: "package/short.js", body: "a" },
          { name: "././@LongLink", type: "L", body: `${long.replace("file", "gnu")}\0` },
          { name: "package/trunc", body: "b" },
        ]),
      ),
    );
    assert.equal(files.get(long.slice("package/".length))?.toString(), "a");
    assert.equal(files.get(long.slice("package/".length).replace("file", "gnu"))?.toString(), "b");
  });

  it("ignores symlinks, hard links and directories", () => {
    const files = readTarball(
      gzipSync(
        tar([
          { name: "package/", type: "5" },
          { name: "package/link.js", type: "2", linkname: "/etc/passwd" },
          { name: "package/hard.js", type: "1", linkname: "package/a.js" },
          { name: "package/a.js", body: "ok" },
        ]),
      ),
    );
    assert.deepEqual([...files.keys()], ["a.js"]);
  });

  // A4: oversized archives and gzip bombs are rejected before they fill memory.
  it("rejects an archive over the compressed size limit", () => {
    assert.throws(() => readTarball(tarball({ "a.js": "x".repeat(1000) }), { ...DEFAULT_LIMITS, maxCompressed: 50 }), /over the 50-byte limit/);
  });

  it("rejects a gzip bomb (unpacks past the limit)", () => {
    const bomb = tarball({ "zeros.js": Buffer.alloc(8 * 1024 * 1024) });
    assert.ok(bomb.length < 64 * 1024, "the fixture compresses well");
    assert.throws(() => readTarball(bomb, { ...DEFAULT_LIMITS, maxUnpacked: 1024 * 1024 }), /unpacks to more than/);
  });

  it("rejects an archive with too many entries", () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.js`, ""]));
    assert.throws(() => readTarball(tarball(files), { ...DEFAULT_LIMITS, maxEntries: 20 }), /more than 20 entries/);
  });

  it("rejects corrupt headers and non-gzip input", () => {
    const raw = tar([{ name: "package/a.js", body: "x" }]);
    raw[0] = raw[0] === 0x70 ? 0x71 : 0x70; // change the name without fixing the checksum
    assert.throws(() => readTarball(gzipSync(raw)), /bad header checksum/);
    assert.throws(() => readTarball(Buffer.from("not gzip")), /not a gzip archive/);
  });

  it("rejects a truncated entry", () => {
    const raw = tar([{ name: "package/a.js", body: "x".repeat(2000) }]);
    assert.throws(() => readTarball(gzipSync(raw.subarray(0, 1024))), /truncated/);
  });
});
