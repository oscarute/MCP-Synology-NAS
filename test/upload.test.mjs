import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { UploadManager } from "../dist/uploads.js";
import { TOKEN, sha256, startStack } from "./helpers.mjs";

let s;
before(async () => { s = await startStack(); });
after(() => s.close());
beforeEach(() => { s.dsm.files.clear(); s.dsm.links.clear(); s.dsm.uploads = 0; s.dsm.beforeUpload = null; });

const noTrace = async (path) => {
  assert.equal(s.dsm.files.has(path), false);
  assert.deepEqual(await s.tempFiles(), []);
};

test("stores a correct upload and reports path, size and sha256", async () => {
  const data = randomBytes(3_000_000);
  const t = await s.ticket("/Dropbox/AI/vídeo ñ.mp4", data);
  assert.equal(t.method, "PUT");
  assert.equal(t.max_bytes, data.length);
  const token = t.headers["x-upload-token"];
  assert.ok(Buffer.from(token, "base64url").length >= 32);
  assert.ok(!t.upload_url.includes(token), "the token must not be in the URL");
  const r = await s.put(t, data);
  assert.deepEqual(r, { status: 201, body: { ok: true, path: "/Dropbox/AI/vídeo ñ.mp4", size: data.length, sha256: sha256(data), overwrote: false } });
  assert.ok(s.dsm.files.get("/Dropbox/AI/vídeo ñ.mp4").equals(data));
  assert.deepEqual(await s.tempFiles(), []);
});

test("rejects a reused token", async () => {
  const data = Buffer.from("once");
  const t = await s.ticket("/Dropbox/a.bin", data);
  assert.equal((await s.put(t, data)).status, 201);
  const r = await s.put(t, data);
  assert.equal(r.status, 410);
  assert.equal(r.body.error, "token_used");
  assert.equal(s.dsm.uploads, 1);
});

test("two simultaneous requests cannot both redeem a token", async () => {
  const data = randomBytes(500_000);
  const t = await s.ticket("/Dropbox/a.bin", data);
  const results = await Promise.all([s.put(t, data), s.put(t, data)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 410]);
  assert.equal(s.dsm.uploads, 1);
});

test("rejects an expired token", async () => {
  const short = await startStack({ uploads: { ttlMs: 50 } });
  try {
    const data = Buffer.from("late");
    const t = await short.ticket("/Dropbox/a.bin", data);
    await new Promise((r) => setTimeout(r, 80));
    const r = await short.put(t, data);
    assert.equal(r.status, 410);
    assert.equal(r.body.error, "token_expired");
    assert.equal(short.dsm.uploads, 0);
  } finally { await short.close(); }
});

test("rejects a missing or wrong token without spending the URL", async () => {
  const data = Buffer.from("x");
  const t = await s.ticket("/Dropbox/a.bin", data);
  assert.equal((await s.put(t, data, {})).status, 401);
  assert.equal((await s.put(t, data, { "x-upload-token": "no" })).status, 401);
  assert.equal((await s.put(t, data, { authorization: `Bearer ${TOKEN}` })).status, 401);
  assert.equal((await s.put(t, data)).status, 201);
});

test("rejects a declared body larger than the ticket", async () => {
  const t = await s.ticket("/Dropbox/a.bin", Buffer.alloc(10));
  const r = await s.put(t, Buffer.alloc(11));
  assert.equal(r.status, 413);
  await noTrace("/Dropbox/a.bin");
});

test("cuts off a chunked body that exceeds the ticket", async () => {
  const t = await s.ticket("/Dropbox/a.bin", Buffer.alloc(100_000));
  let sent = 0;
  const body = new ReadableStream({
    pull(c) { if (sent >= 50_000_000) return c.close(); sent += 65536; c.enqueue(new Uint8Array(65536)); },
  });
  const r = await s.put(t, body);
  assert.equal(r.status, 413);
  await noTrace("/Dropbox/a.bin");
});

test("rejects a short body and an interrupted one", async () => {
  const t = await s.ticket("/Dropbox/a.bin", Buffer.alloc(10));
  assert.equal((await s.put(t, Buffer.alloc(9))).body.error, "size_mismatch");

  const u = await s.ticket("/Dropbox/a.bin", Buffer.alloc(1000));
  await new Promise((resolve) => {
    const req = request(u.upload_url, { method: "PUT", headers: { ...u.headers, "content-length": 1000 } });
    req.on("error", resolve);
    req.write(Buffer.alloc(500), () => setTimeout(() => req.destroy(new Error("cut")), 50));
  });
  await new Promise((r) => setTimeout(r, 100));
  await noTrace("/Dropbox/a.bin");
});

test("rejects a wrong sha256 and stores nothing", async () => {
  const t = await s.ticket("/Dropbox/a.bin", Buffer.from("good"));
  const r = await s.put(t, Buffer.from("evil"));
  assert.equal(r.status, 422);
  assert.equal(r.body.error, "sha256_mismatch");
  await noTrace("/Dropbox/a.bin");
});

test("overwrite=false refuses an existing file when creating the URL", async () => {
  s.dsm.files.set("/Dropbox/a.bin", Buffer.from("old"));
  assert.match((await s.ticket("/Dropbox/a.bin", Buffer.from("new"))).error, /already exists/);
});

test("overwrite=false is checked again when the upload ends", async () => {
  const data = Buffer.from("new");
  const t = await s.ticket("/Dropbox/a.bin", data);
  s.dsm.files.set("/Dropbox/a.bin", Buffer.from("old"));
  const r = await s.put(t, data);
  assert.equal(r.status, 409);
  assert.equal(s.dsm.files.get("/Dropbox/a.bin").toString(), "old");

  // The file shows up between the last check and DSM storing the upload.
  const u = await s.ticket("/Dropbox/b.bin", data);
  s.dsm.beforeUpload = () => s.dsm.files.set("/Dropbox/b.bin", Buffer.from("old"));
  assert.equal((await s.put(u, data)).status, 409);
  assert.equal(s.dsm.files.get("/Dropbox/b.bin").toString(), "old");
});

test("overwrite=true replaces the file", async () => {
  s.dsm.files.set("/Dropbox/a.bin", Buffer.from("old"));
  const data = Buffer.from("new content");
  const r = await s.put(await s.ticket("/Dropbox/a.bin", data, { overwrite: true }), data);
  assert.equal(r.body.overwrote, true);
  assert.ok(s.dsm.files.get("/Dropbox/a.bin").equals(data));
});

test("refuses paths that escape the allowed folders", async () => {
  const data = Buffer.from("x");
  for (const path of ["/Dropbox/../Other/a", "/Dropbox/AI/../../Other/a", "/Other/a", "/DropboxEvil/a", "/Dropbox", "/Dropbox/Private/a", "Dropbox/a", "/Dropbox/a\nb"]) {
    assert.ok((await s.ticket(path, data)).error, path);
  }
});

test("refuses links leading out of the share, also after creating the URL", async () => {
  const data = Buffer.from("x");
  const t = await s.ticket("/Dropbox/AI/a.bin", data);
  s.dsm.links.set("/Dropbox/AI", "/volume1/Other");
  assert.match((await s.ticket("/Dropbox/AI/a.bin", data)).error, /link or mount/);
  const r = await s.put(t, data);
  assert.equal(r.status, 403);
  assert.equal(s.dsm.uploads, 0);
});

test("enforces the global size limit and the rate limit", async () => {
  const limited = await startStack({ uploads: { maxBytes: 5, ratePerMinute: 2 } });
  try {
    assert.match((await limited.ticket("/Dropbox/a", Buffer.alloc(6))).error, /above the upload limit/);
    const data = Buffer.from("ok");
    const t = await limited.ticket("/Dropbox/a", data);
    await limited.put(t, data, {});
    await limited.put(t, data, {});
    assert.equal((await limited.put(t, data)).status, 429);
  } finally { await limited.close(); }
});

test("only accepts PUT", async () => {
  const t = await s.ticket("/Dropbox/a.bin", Buffer.from("x"));
  assert.equal((await fetch(t.upload_url)).status, 405);
});

test("sweeps orphaned temporary files but not unrelated ones", async () => {
  const stack = await startStack();
  await stack.close();
  const { mkdtemp, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "sweep-"));
  const old = join(dir, "a".repeat(32) + ".part");
  await writeFile(old, "x");
  await utimes(old, 1, 1);
  await writeFile(join(dir, "b".repeat(32) + ".part"), "recent");
  await writeFile(join(dir, "keep.txt"), "x");
  await new UploadManager({ tempDir: dir, ttlMs: 1000 }).sweep(3_600_000);
  assert.deepEqual((await readdir(dir)).sort(), ["b".repeat(32) + ".part", "keep.txt"]);
});

test("logs neither the token nor the URL", async () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const data = Buffer.from("x");
    const t = await s.ticket("/Dropbox/a.bin", data);
    await s.put(t, data);
    await s.put(t, data);
    const log = lines.join("\n");
    assert.match(log, /stored/);
    assert.ok(!log.includes(t.headers["x-upload-token"]));
    assert.ok(!log.includes(t.upload_url.split("/").pop()));
  } finally { console.error = original; }
});

test("survives an expired DSM session and reports DSM failures", async () => {
  const data = randomBytes(300_000);
  s.dsm.uploadErrors = [119];
  assert.equal((await s.put(await s.ticket('/Dropbox/q"uote.bin', data), data)).status, 201);
  assert.equal(s.dsm.files.size, 1);
  s.dsm.uploadErrors = [416];
  const r = await s.put(await s.ticket("/Dropbox/full.bin", data), data);
  assert.equal(r.status, 502);
  assert.match(r.body.message, /No space left/);
  assert.deepEqual(await s.tempFiles(), []);
});
