// tests/0026-fetch-decoding.test.mjs
// Area: Loop-G G-1 + G-2: ctx_index(url) decoded every fetched body as UTF-8 and safeFetch never
// handled Content-Encoding. A windows-1253 page indexed as U+FFFD mojibake under a success reply
// (stored text unsearchable), and a gzipped page indexed as compressed garbage under a success
// reply. The fix: safeFetch sends accept-encoding and decompresses gzip/deflate/br inside
// readBody (an encoding it cannot decode, or a corrupt stream, is FETCH_FAILED, never a silent
// garbage body), and the url branch of ctx_index decodes by the declared charset: the
// content-type header first, then an HTML <meta charset> for pages that declare it only there,
// then UTF-8.
// Rig: a local forward proxy acts as origin for proxy-only hostnames (the D-1403 path, the same
// rig as the Loop-G repro). No external network.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync, deflateSync, brotliCompressSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnBundle } from "../e2e/harness/mcp-client.mjs";

const REPO = join(import.meta.dirname, "..");
const GREEK = "αλφαβητο"; // the word the charset cases must store searchably
// windows-1253 bytes for GREEK (single-byte encoding; every byte >= 0x80 dies as U+FFFD under UTF-8).
const WIN1253 = { "α": 0xe1, "λ": 0xeb, "φ": 0xf6, "β": 0xe2, "η": 0xe7, "τ": 0xf4, "ο": 0xef };
const greekBytes = Buffer.from([...GREEK].map((c) => WIN1253[c]));
const page1253 = (meta) => Buffer.concat([
  Buffer.from("<html><head>" + meta + "</head><body><p>charsetpage "),
  greekBytes,
  Buffer.from(" end</p></body></html>"),
]);
const plainPage = (word) => Buffer.from("<html><body><p>encodedpage " + word + " end</p></body></html>", "utf8");

const PAGES = {
  "/charset-header": { type: "text/html; charset=windows-1253", body: page1253("") },
  "/charset-meta": { type: "text/html", body: page1253("<meta charset=\"windows-1253\">") },
  "/gzip": { type: "text/html", encoding: "gzip", body: gzipSync(plainPage("gzipword")) },
  "/deflate": { type: "text/html", encoding: "deflate", body: deflateSync(plainPage("deflateword")) },
  "/br": { type: "text/html", encoding: "br", body: brotliCompressSync(plainPage("brotliword")) },
  "/bad-encoding": { type: "text/html", encoding: "zstd", body: plainPage("zstdword") },
  "/corrupt-gzip": { type: "text/html", encoding: "gzip", body: plainPage("corruptword") },
};

describe("fetch decoding: charset and content-encoding reach the index as real text", () => {
  let root, bundleDir, proxy, proxyPort, client;

  before(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-fetch-decoding-")));
    bundleDir = join(root, "bundle");
    const r = spawnSync(process.execPath, [join(REPO, "build", "build.mjs"), "--out", bundleDir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    proxy = http.createServer((req, res) => {
      const path = Object.keys(PAGES).find((p) => req.url.includes(p));
      if (path === undefined) { res.writeHead(404); res.end(); return; }
      const page = PAGES[path];
      const headers = { "content-type": page.type };
      if (page.encoding !== undefined) headers["content-encoding"] = page.encoding;
      res.writeHead(200, headers);
      res.end(page.body);
    });
    await new Promise((res) => proxy.listen(0, "127.0.0.1", res));
    proxyPort = proxy.address().port;
    const home = join(root, "home");
    const work = join(root, "work");
    mkdirSync(home); mkdirSync(work);
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "", HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, http_proxy: `http://127.0.0.1:${proxyPort}` };
    client = spawnBundle(join(bundleDir, "server.mjs"), env, ["--agent", "opencode"], { cwd: work });
    await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "w12", version: "0" } });
  });

  after(async () => {
    if (client !== undefined) await client.close();
    if (proxy !== undefined) proxy.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* tmp cleanup is best-effort */ }
  });

  const index = (path) => client.request("tools/call", { name: "ctx_index", arguments: { url: "http://w12.invalid" + path } });
  const found = async (query) => {
    const s = await client.request("tools/call", { name: "ctx_search", arguments: { queries: [query] } });
    return s.content[0].text.includes(query);
  };

  test("G-1: a charset=windows-1253 page indexes its real text, searchable", { timeout: 60000 }, async () => {
    const r = await index("/charset-header");
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.ok(await found(GREEK), "the Greek word must be found: the stored text is the decoded page, not mojibake");
  });

  test("G-1: a page declaring its charset only in <meta> indexes its real text", { timeout: 60000 }, async () => {
    const r = await index("/charset-meta");
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.ok(await found(GREEK), "the Greek word must be found via the meta charset fallback");
  });

  test("G-2: gzip, deflate and br bodies index their real text, searchable", { timeout: 60000 }, async () => {
    for (const [path, word] of [["/gzip", "gzipword"], ["/deflate", "deflateword"], ["/br", "brotliword"]]) {
      const r = await index(path);
      assert.notEqual(r.isError, true, path + ": " + r.content[0].text);
      assert.ok(await found(word), path + " must index its decompressed text");
    }
  });

  test("G-2: an encoding safeFetch cannot decode fails the fetch, never a garbage index", { timeout: 60000 }, async () => {
    const r = await index("/bad-encoding");
    assert.equal(r.isError, true, "an unsupported content-encoding must surface as an error reply, got: " + r.content[0].text);
    assert.ok(!(await found("zstdword")), "nothing from the undecodable body may be indexed");
  });

  test("G-2: a corrupt gzip stream fails the fetch, never a garbage index", { timeout: 60000 }, async () => {
    const r = await index("/corrupt-gzip");
    assert.equal(r.isError, true, "a corrupt gzip body must surface as an error reply, got: " + r.content[0].text);
    assert.ok(!(await found("corruptword")), "nothing from the corrupt body may be indexed");
  });
});
