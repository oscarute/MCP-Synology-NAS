import { createHash } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DsmClient } from "../dist/client.js";
import { startHttpServer } from "../dist/http.js";
import { SecurityPolicy } from "../dist/security.js";

export const TOKEN = "test-token";
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const APIS = [
  "SYNO.API.Auth",
  "SYNO.FileStation.List",
  "SYNO.FileStation.Search",
  "SYNO.FileStation.Upload",
  "SYNO.FileStation.Download",
  "SYNO.DownloadStation.Task",
];

/** In-memory stand-in for the DSM endpoints these tools use. */
async function startFakeDsm() {
  const dsm = {
    files: new Map(),
    folders: new Set(["/Dropbox", "/Dropbox/AI", "/Other"]),
    /** path -> real location, for links leading elsewhere */
    links: new Map(),
    tasks: [],
    uploads: 0,
    /** DSM error codes to answer the next uploads with */
    uploadErrors: [],
    beforeUpload: null,
    searches: new Map(),
    searchStarts: 0,
    /** How many of the next searches end without a result */
    blankSearches: 0,
  };

  const getinfo = (paths) =>
    paths.map((path) => {
      const isdir = dsm.folders.has(path);
      if (!isdir && !dsm.files.has(path)) return { path };
      const link = [...dsm.links].find(([p]) => path === p || path.startsWith(p + "/"));
      return {
        path,
        name: path.split("/").pop(),
        isdir,
        additional: {
          size: dsm.files.get(path)?.length ?? 0,
          real_path: link ? path.replace(link[0], link[1]) : `/volume1${path}`,
        },
      };
    });

  const children = (folder) =>
    [...dsm.folders, ...dsm.files.keys()].filter((p) => p.startsWith(folder + "/") && !p.slice(folder.length + 1).includes("/"));
  const matches = (name, patterns) =>
    patterns.split(",").some((p) => {
      const glob = /[*?]/.test(p) ? p : `*${p}*`;
      return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(name);
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://dsm");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const type = req.headers["content-type"] ?? "";
    let params = url.searchParams;
    if (type.startsWith("multipart/")) {
      params = await new Response(body, { headers: { "content-type": type } }).formData();
    } else if (body.length) {
      params = new URLSearchParams(body.toString());
    }
    const ok = (data) => res.end(JSON.stringify({ success: true, data }));
    const call = `${params.get("api")}/${params.get("method")}`;

    if (call === "SYNO.API.Info/query") {
      return ok(Object.fromEntries(APIS.map((a) => [a, { path: "entry.cgi", minVersion: 1, maxVersion: 3 }])));
    }
    if (call === "SYNO.API.Auth/login") return ok({ sid: "sid" });
    if (call === "SYNO.FileStation.List/getinfo") {
      return ok({ files: getinfo(JSON.parse(params.get("path"))) });
    }
    if (call === "SYNO.FileStation.List/list") {
      const pattern = params.get("pattern");
      // Real DSM fails this way when the pattern is not plain text.
      if (pattern?.startsWith("[")) { res.statusCode = 502; return res.end("<html>Bad Gateway</html>"); }
      const files = getinfo(children(params.get("folder_path")))
        .filter((f) => !pattern || matches(f.name, pattern))
        .filter((f) => params.get("filetype") !== "file" || !f.isdir);
      return ok({ total: files.length, files });
    }
    if (call === "SYNO.FileStation.Search/start") {
      const taskid = `t${++dsm.searchStarts}`;
      const pattern = params.get("pattern");
      const extension = params.get("extension");
      const files = getinfo(children(params.get("folder_path")))
        .filter((f) => pattern && matches(f.name, pattern))
        .filter((f) => !extension || (!f.isdir && extension.split(",").includes(f.name.split(".").pop())));
      dsm.searches.set(taskid, dsm.blankSearches-- > 0 ? { finished: true } : { finished: true, total: files.length, files });
      return ok({ taskid });
    }
    if (call === "SYNO.FileStation.Search/list") return ok(dsm.searches.get(params.get("taskid")));
    if (call === "SYNO.FileStation.Search/clean") { dsm.searches.delete(params.get("taskid")); return ok({}); }
    if (call === "SYNO.FileStation.Download/download") {
      res.setHeader("content-type", "application/octet-stream");
      return res.end(dsm.files.get(JSON.parse(params.get("path"))[0]));
    }
    if (call === "SYNO.FileStation.Upload/upload") {
      const failure = dsm.uploadErrors.shift();
      if (failure) return res.end(JSON.stringify({ success: false, error: { code: failure } }));
      dsm.uploads += 1;
      dsm.beforeUpload?.();
      const file = params.get("file");
      const path = `${params.get("path")}/${file.name}`;
      if (dsm.files.has(path) && params.get("overwrite") === "skip") return ok({ blSkip: true });
      dsm.files.set(path, Buffer.from(await file.arrayBuffer()));
      return ok({ blSkip: false });
    }
    if (call === "SYNO.DownloadStation.Task/list") return ok({ total: dsm.tasks.length, tasks: dsm.tasks });
    if (call === "SYNO.DownloadStation.Task/delete") {
      const force = params.get("force_complete") === "true";
      return ok(params.get("id").split(",").map((id) => {
        const task = dsm.tasks.find((t) => t.id === id);
        const error = task.locked || (force && (!task.additional.transfer.size_downloaded || task.status === "finished")) ? 405 : 0;
        if (!error) dsm.tasks = dsm.tasks.filter((t) => t.id !== id);
        return { id, error };
      }));
    }
    res.end(JSON.stringify({ success: false, error: { code: 103 } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  dsm.url = `http://127.0.0.1:${server.address().port}`;
  dsm.close = () => { server.closeAllConnections(); server.close(); };
  return dsm;
}

export async function startStack(options = {}) {
  const dsm = await startFakeDsm();
  const tempDir = await mkdtemp(join(tmpdir(), "upload-test-"));
  const uploads = options.uploads === null ? undefined : {
    publicUrl: "http://placeholder",
    maxBytes: 200 * 1024 * 1024,
    ttlMs: 900_000,
    ratePerMinute: 1000,
    tempDir,
    ...options.uploads,
  };
  const config = {
    credentials: { user: "u", password: "p", baseUrl: dsm.url, insecureTls: false, sessionTtlMs: 1e6, timeoutMs: 5000, maxRetries: 0 },
    policy: new SecurityPolicy({
      readOnly: false, allowDelete: true, allowSystemControl: false, allowGenericApi: false,
      allowedPaths: [], deniedPaths: ["/Dropbox/Private"], maxReadBytes: 1024 * 1024,
      uploadsEnabled: Boolean(uploads), uploadPaths: ["/Dropbox"],
      ...options.policy,
    }),
    transport: "http", port: 0, host: "127.0.0.1", mcpToken: TOKEN, logLevel: "info",
    sessionIdleMs: options.sessionIdleMs ?? 3_600_000,
    uploads,
  };
  const http = await startHttpServer(new DsmClient(config.credentials), config);
  const base = `http://127.0.0.1:${http.address().port}`;
  if (uploads) uploads.publicUrl = base;

  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    }));
    return client;
  };
  const client = await connect();
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  const ticket = (path, data, extra = {}) =>
    call("create_upload_url", { path, size: data.length, sha256: sha256(data), ...extra });
  const put = async (t, body, headers = t.headers) => {
    const response = await fetch(t.upload_url, { method: "PUT", headers, body, duplex: "half" });
    return { status: response.status, body: await response.json() };
  };
  return {
    dsm, base, client, connect, call, ticket, put,
    tempFiles: () => readdir(tempDir),
    close: async () => {
      await client.close();
      http.closeAllConnections();
      http.close();
      dsm.close();
    },
  };
}
