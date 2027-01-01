import type { ToolContext } from "./tool.js";
import { humanBytes, pathParam } from "./tool.js";
import { SynologyError } from "./errors.js";
import { PolicyError } from "./security.js";

/** The destination already exists and the caller did not allow replacing it. */
export class ConflictError extends Error {
  constructor(path: string) {
    super(
      `"${path}" already exists and overwrite is false, so nothing was written. Choose another name, or set overwrite to true to replace it.`,
    );
    this.name = "ConflictError";
  }
}

export type FileState = { exists: boolean; isDir: boolean; size: number };

type InfoEntry = {
  path: string;
  name?: string;
  isdir?: boolean;
  additional?: { size?: number; real_path?: string };
};

export function splitPath(path: string): { folder: string; filename: string } {
  const lastSlash = path.lastIndexOf("/");
  return {
    folder: lastSlash > 0 ? path.slice(0, lastSlash) : "/",
    filename: path.slice(lastSlash + 1),
  };
}

/**
 * DSM answers getinfo for a missing path with an entry that carries only the
 * path (sometimes an error code), not with a failure, so existence is read
 * from the presence of a name.
 */
async function getInfo(ctx: ToolContext, paths: string[]): Promise<InfoEntry[]> {
  const data = await ctx.client.request<{ files?: InfoEntry[] }>(
    "SYNO.FileStation.List",
    "getinfo",
    { path: pathParam(paths), additional: pathParam(["size", "real_path"]) },
  );
  return paths.map(
    (path, i) =>
      data.files?.find((entry) => entry.path === path) ??
      data.files?.[i] ?? { path },
  );
}

function toState(entry: InfoEntry): FileState {
  return {
    exists: Boolean(entry.name),
    isDir: entry.isdir === true,
    size: entry.additional?.size ?? 0,
  };
}

export async function getFileState(
  ctx: ToolContext,
  path: string,
): Promise<FileState> {
  const [entry] = await getInfo(ctx, [path]);
  return toState(entry);
}

/** DSM paths compare case-insensitively at share level, and Unicode may be NFD. */
const comparable = (path: string): string =>
  path.normalize("NFC").toLowerCase().replace(/\/+$/, "");

/**
 * Compares the real location DSM reports for every existing level of the path
 * with the one its share implies. A level that lives anywhere else is a link
 * or mount leading out of the validated path, which the path checks alone
 * cannot see.
 */
export async function assertNotRedirected(
  ctx: ToolContext,
  path: string,
): Promise<FileState> {
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new PolicyError(
      `"${path}" must name a file inside a shared folder, e.g. /Documents/report.pdf.`,
    );
  }
  const levels = segments.map((_, i) => "/" + segments.slice(0, i + 1).join("/"));
  const entries = await getInfo(ctx, levels);
  const share = entries[0];
  const root = share.additional?.real_path;
  if (!share.name) {
    throw new Error(`The shared folder "${levels[0]}" does not exist or is not accessible.`);
  }
  if (!root) {
    throw new PolicyError(
      `Refused: DSM did not report the real location of "${levels[0]}", so links leading out of it cannot be ruled out.`,
    );
  }
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.name) break;
    const expected = `${root.replace(/\/+$/, "")}/${segments.slice(1, i + 1).join("/")}`;
    const real = entry.additional?.real_path;
    if (!real || comparable(real) !== comparable(expected)) {
      throw new PolicyError(
        `Refused: "${levels[i]}" is a link or mount that leads outside its shared folder.`,
      );
    }
    if (i < entries.length - 1 && !entry.isdir) {
      throw new Error(`"${levels[i]}" is a file, not a folder.`);
    }
  }
  return toState(entries[entries.length - 1]);
}

const locks = new Map<string, Promise<unknown>>();

/** Serializes this server's writes to one path, so two edits cannot interleave. */
export async function withPathLock<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = comparable(path);
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  const settled = current.catch(() => undefined);
  locks.set(key, settled);
  try {
    return await current;
  } finally {
    if (locks.get(key) === settled) locks.delete(key);
  }
}

export type StoreOptions = {
  overwrite: boolean;
  createParents: boolean;
  contentType: string;
};

/** A file on local disk, streamed to DSM without loading it into memory. */
export type LocalFile = { filePath: string; size: number };

const FILE_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Sends a complete file to DSM and confirms it landed. Callers must hold the
 * path lock and have validated the path.
 */
export async function storeFile(
  ctx: ToolContext,
  path: string,
  content: Uint8Array | LocalFile,
  options: StoreOptions,
): Promise<{ replaced: boolean }> {
  const { folder, filename } = splitPath(path);
  const size = content instanceof Uint8Array ? content.length : content.size;

  const before = await getFileState(ctx, path);
  if (before.exists && before.isDir) {
    throw new Error(`"${path}" is a folder, not a file.`);
  }
  if (before.exists && !options.overwrite) throw new ConflictError(path);

  const api = "SYNO.FileStation.Upload";
  const fields = {
    path: folder,
    create_parents: options.createParents,
    overwrite: options.overwrite ? "overwrite" : "skip",
  };
  let result: { blSkip?: boolean } | undefined;
  try {
    result =
      content instanceof Uint8Array
        ? await ctx.client.requestUpload<{ blSkip?: boolean }>(
            api,
            "upload",
            fields,
            { filename, bytes: content, contentType: options.contentType },
            // Replaying an upload that did land would report a false conflict.
            { maxRetries: options.overwrite ? undefined : 0 },
          )
        : await ctx.client.requestFileUpload<{ blSkip?: boolean }>(
            api,
            "upload",
            fields,
            { filename, ...content },
            FILE_UPLOAD_TIMEOUT_MS,
          );
  } catch (error) {
    if (error instanceof SynologyError && [414, 1805].includes(error.code)) {
      throw new ConflictError(path);
    }
    throw error;
  }
  // With "skip", DSM reports success even when a file that appeared after the
  // check above made it discard the upload.
  if (result?.blSkip === true) throw new ConflictError(path);

  const after = await getFileState(ctx, path);
  if (!after.exists || after.size !== size) {
    throw new Error(
      `DSM accepted the upload of "${path}" but the stored file is ${after.exists ? humanBytes(after.size) : "missing"} instead of ${humanBytes(size)}. Check it before relying on it.`,
    );
  }
  return { replaced: before.exists };
}
