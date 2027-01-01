import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../dist/config.js";
import { TOKEN, sha256, startStack } from "./helpers.mjs";

let s;
before(async () => { s = await startStack(); });
after(() => s.close());
beforeEach(() => { s.dsm.files.clear(); s.dsm.links.clear(); s.dsm.uploads = 0; });

const N = "/Dropbox/notes.md";
const text = () => s.dsm.files.get(N).toString();
const put = (value) => s.dsm.files.set(N, Buffer.from(value));

test("write_file reports a conflict instead of a false success", async () => {
  put("old");
  assert.match((await s.call("write_file", { path: N, content: "new" })).error, /already exists/);
  assert.equal(text(), "old");
  assert.equal((await s.call("write_file", { path: N, content: "new", overwrite: true })).bytesWritten, 3);
  assert.equal(text(), "new");
  await s.call("write_file", { path: "/Dropbox/b", content: "aG9sYQ==", encoding: "base64" });
  assert.equal(s.dsm.files.get("/Dropbox/b").toString(), "hola");
});

test("edit_file replaces a unique passage literally", async () => {
  put("\uFEFFuno\r\ndos\r\ntrés");
  const r = await s.call("edit_file", { path: N, old_text: "dos", new_text: "$& $1" });
  assert.equal(text(), "\uFEFFuno\r\n$& $1\r\ntrés");
  assert.equal(r.sha256, sha256(s.dsm.files.get(N)));
});

test("edit_file refuses missing, repeated and overlapping matches", async () => {
  put("aaa b b");
  for (const old_text of ["zz", "b", "aa"]) {
    assert.ok((await s.call("edit_file", { path: N, old_text, new_text: "x" })).error, old_text);
  }
  assert.equal(s.dsm.uploads, 0);
});

test("expected_sha256 protects changes made by others", async () => {
  put("one");
  const stale = sha256("other");
  assert.match((await s.call("edit_file", { path: N, old_text: "one", new_text: "x", expected_sha256: stale })).error, /changed since/);
  assert.match((await s.call("append_file", { path: N, content: "x", expected_sha256: stale })).error, /changed since/);
  assert.equal(text(), "one");
  assert.ok((await s.call("append_file", { path: N, content: " two", expected_sha256: sha256("one") })).sha256);
  assert.equal(text(), "one two");
});

test("concurrent appends are not lost", async () => {
  put("");
  await Promise.all(["a", "b", "c", "d"].map((content) => s.call("append_file", { path: N, content })));
  assert.equal([...text()].sort().join(""), "abcd");
});

test("text edits refuse binaries, missing files, links and escapes", async () => {
  s.dsm.files.set(N, Buffer.from([0xff, 0xfe, 0x00]));
  assert.match((await s.call("append_file", { path: N, content: "x" })).error, /not UTF-8/);
  assert.match((await s.call("append_file", { path: "/Dropbox/none", content: "x" })).error, /No such file/);
  assert.ok((await s.call("append_file", { path: "/Dropbox/../Other/a", content: "x" })).error);
  put("ok");
  s.dsm.links.set(N, "/volume1/Other/secret");
  assert.match((await s.call("append_file", { path: N, content: "x" })).error, /link or mount/);
});

test("deletes a download that never started, and surfaces DSM's refusals", async () => {
  const task = (id, title, size_downloaded, locked) => ({ id, title, status: "waiting", size: 9, locked, additional: { transfer: { size_downloaded } } });
  s.dsm.tasks = [task("1", "empty", 0), task("2", "partial", 5), task("3", "stuck", 0, true)];
  const r = await s.call("control_download_task", { titles: ["empty", "partial"], action: "delete" });
  assert.deepEqual(r.taskIds, ["1", "2"]);
  assert.match((await s.call("control_download_task", { titles: ["stuck"], action: "delete" })).error, /"stuck".*405/);
});

test("deletes a finished download with the default options", async () => {
  s.dsm.tasks = [{ id: "4", title: "done", status: "finished", size: 9, additional: { transfer: { size_downloaded: 9 } } }];
  const r = await s.call("control_download_task", { titles: ["done"], action: "delete" });
  assert.deepEqual(r.taskIds, ["4"]);
  assert.equal(s.dsm.tasks.length, 0);
});

test("the MCP endpoint still requires its token", async () => {
  assert.equal((await fetch(s.base, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${s.base}/other`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
});

test("without uploads the tool is hidden and the endpoint does not exist", async () => {
  const off = await startStack({ uploads: null });
  try {
    const { tools } = await off.client.listTools();
    assert.ok(!tools.some((t) => t.name === "create_upload_url"));
    assert.ok(tools.some((t) => t.name === "write_file"));
    assert.equal((await fetch(`${off.base}/upload/${"a".repeat(32)}`, { method: "PUT" })).status, 404);
  } finally { await off.close(); }
});

test("idle sessions are dropped", async () => {
  const quick = await startStack({ sessionIdleMs: 150 });
  try {
    const count = async () => (await (await fetch(`${quick.base}/healthz`)).json()).activeSessions;
    const init = await fetch(quick.base, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
    await init.text();
    assert.equal(await count(), 2);
    await new Promise((r) => setTimeout(r, 500));
    // The helper's client keeps its event stream open, so only it survives.
    assert.equal(await count(), 1);
  } finally { await quick.close(); }
});

test("SYNOLOGY_PUBLIC_URL must be https and enables uploads", () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { SYNOLOGY_URL: "https://nas:5001", SYNOLOGY_USER: "u", SYNOLOGY_PASSWORD: "p", SYNOLOGY_MCP_TOKEN: "t", SYNOLOGY_READONLY: "false" });
    delete process.env.SYNOLOGY_PUBLIC_URL;
    assert.equal(loadConfig().uploads, undefined);
    process.env.SYNOLOGY_PUBLIC_URL = "http://nas.example";
    assert.throws(() => loadConfig(), /https/);
    process.env.SYNOLOGY_PUBLIC_URL = "https://nas.example/mcp/";
    const c = loadConfig();
    assert.equal(c.uploads.publicUrl, "https://nas.example/mcp");
    assert.equal(c.uploads.maxBytes, 200 * 1024 * 1024);
    assert.equal(c.uploads.ttlMs, 900_000);
    assert.equal(c.policy.uploadsEnabled, true);
  } finally { process.env = saved; }
});

const seed = () => {
  for (const name of ["a.pdf", "b.TXT", "c.txt", "d.mp4"]) s.dsm.files.set(`/Dropbox/${name}`, Buffer.from("x"));
};
const names = (r) => r.files.map((f) => f.name).sort();

test("list_files filters by extension, in any spelling, without folders", async () => {
  seed();
  s.dsm.folders.add("/Dropbox/folder.pdf");
  try {
    const r = await s.call("list_files", { path: "/Dropbox", filterExtensions: ["pdf", ".txt", "*.none"] });
    assert.deepEqual(names(r), ["a.pdf", "b.TXT", "c.txt"]);
    assert.deepEqual(names(await s.call("list_files", { path: "/Dropbox" })), ["AI", "a.pdf", "b.TXT", "c.txt", "d.mp4", "folder.pdf"]);
  } finally { s.dsm.folders.delete("/Dropbox/folder.pdf"); }
});

test("search_files finds by extension alone, by pattern, and by both", async () => {
  seed();
  const search = async (args) => names(await s.call("search_files", { path: "/Dropbox", ...args }));
  assert.deepEqual(await search({ extensions: ["pdf", ".mp4"] }), ["a.pdf", "d.mp4"]);
  assert.deepEqual(await search({ pattern: "a" }), ["AI", "a.pdf"]);
  assert.deepEqual(await search({ pattern: "a", extensions: ["pdf"] }), ["a.pdf"]);
  assert.equal(s.dsm.searches.size, 0, "tasks must not stay on the NAS");
});

test("search_files retries searches DSM ends without a result", async () => {
  seed();
  s.dsm.blankSearches = 3;
  const r = await s.call("search_files", { path: "/Dropbox", extensions: ["pdf"] });
  assert.deepEqual(names(r), ["a.pdf"]);
  assert.equal(r.complete, true);

  s.dsm.blankSearches = 100;
  const blank = await s.call("search_files", { path: "/Dropbox", extensions: ["pdf"] });
  assert.equal(blank.complete, false);
  assert.match(blank.note, /may be matches/);

  s.dsm.blankSearches = 0;
  const starts = s.dsm.searchStarts;
  const none = await s.call("search_files", { path: "/Dropbox", extensions: ["zip"] });
  assert.equal(none.complete, true);
  assert.equal(none.total, 0);
  assert.equal(s.dsm.searchStarts, starts + 1, "a real empty result is not retried");
});
