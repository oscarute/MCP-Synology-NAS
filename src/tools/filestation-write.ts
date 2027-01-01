import { createHash } from "node:crypto";
import { z } from "zod";
import { defineTool, humanBytes, isoTime, pathParam } from "../tool.js";
import type { ToolContext } from "../tool.js";
import {
  ConflictError,
  assertNotRedirected,
  storeFile,
  withPathLock,
} from "../files.js";
import { UPLOAD_TOKEN_HEADER } from "../uploads.js";

const TEXT_TYPE = "text/plain; charset=utf-8";

const EXPECTED_SHA256 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hexadecimal characters")
  .optional()
  .describe("Refuse the change unless the current file has this SHA-256");

const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Reads a text file, transforms it and stores it whole, one writer at a time. */
async function rewriteText(
  ctx: ToolContext,
  tool: string,
  input: string,
  expectedSha256: string | undefined,
  transform: (text: string) => string,
) {
  ctx.policy.assertWritable(tool);
  const path = ctx.policy.assertFileWritable(input);

  return withPathLock(path, async () => {
    const state = await assertNotRedirected(ctx, path);
    if (!state.exists) throw new Error(`No such file on the NAS: ${path}`);
    if (state.isDir) throw new Error(`${path} is a folder, not a file.`);
    if (state.size > ctx.policy.maxReadBytes) {
      throw new Error(
        `${path} is ${humanBytes(state.size)}, above the ${humanBytes(ctx.policy.maxReadBytes)} limit for editing in place (SYNOLOGY_MAX_READ_BYTES).`,
      );
    }

    // DSM rejects a download of an empty file on some builds; skip the trip.
    const before =
      state.size === 0
        ? new Uint8Array()
        : (
            await ctx.client.requestBinary(
              "SYNO.FileStation.Download",
              "download",
              { path: pathParam([path]), mode: "download" },
            )
          ).bytes;
    if (before.length !== state.size) {
      throw new Error(
        `DSM returned ${before.length} of ${state.size} bytes of ${path}; nothing was changed.`,
      );
    }
    const previousSha256 = sha256Hex(before);
    if (expectedSha256 && expectedSha256.toLowerCase() !== previousSha256) {
      throw new Error(
        `${path} changed since it was read: its sha256 is ${previousSha256}. Nothing was written; read it again before editing.`,
      );
    }

    let text: string;
    try {
      // ignoreBOM keeps a leading BOM in the text so it survives the rewrite.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before);
    } catch {
      throw new Error(`${path} is not UTF-8 text, so it cannot be edited in place.`);
    }

    const after = new Uint8Array(Buffer.from(transform(text), "utf-8"));
    await storeFile(ctx, path, after, {
      overwrite: true,
      createParents: false,
      contentType: TEXT_TYPE,
    });
    return {
      path,
      bytes: after.length,
      previous_sha256: previousSha256,
      sha256: sha256Hex(after),
    };
  });
}

/**
 * Copy, move, delete, compress and extract all run as DSM background tasks.
 * Every one of them is polled here rather than returning a task id, because a
 * bare task id is useless to a model that cannot reliably decide to poll it.
 */
async function awaitBackgroundTask(
  ctx: ToolContext,
  api: string,
  taskId: string,
  timeoutSeconds: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (Date.now() < deadline) {
    const status = await ctx.client.request<Record<string, unknown>>(
      api,
      "status",
      { taskid: taskId },
    );
    if (status.finished === true) return status;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }

  return {
    finished: false,
    note: `The operation is still running on the NAS after ${timeoutSeconds}s. It will continue in the background; check File Station or raise timeoutSeconds.`,
  };
}

export const fileStationWriteTools = [
  defineTool({
    name: "create_folder",
    title: "Create a folder",
    description:
      "Creates one or more folders on the NAS. Parent folders can be created automatically. Safe to call when the folder may already exist by setting failIfExists to false.",
    idempotent: true,
    schema: z.object({
      parentPath: z
        .string()
        .describe("Existing folder to create inside, e.g. /Documents"),
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .describe("Folder names to create inside parentPath"),
      createParents: z.boolean().default(true),
      failIfExists: z.boolean().default(false),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("create_folder");
      const parent = ctx.policy.assertPathAllowed(args.parentPath);
      // Validate each resulting path too, so names cannot smuggle a traversal.
      for (const name of args.names) {
        ctx.policy.assertPathAllowed(`${parent}/${name}`);
      }

      const data = await ctx.client.request<{ folders: unknown[] }>(
        "SYNO.FileStation.CreateFolder",
        "create",
        {
          folder_path: pathParam([parent]),
          name: pathParam(args.names),
          force_parent: args.createParents,
        },
      );
      return {
        parent,
        created: args.names.map((name) => `${parent}/${name}`),
        result: data.folders,
      };
    },
  }),

  defineTool({
    name: "write_file",
    title: "Create or overwrite a file",
    description:
      "Creates a small text file on the NAS from content passed in the call, such as notes or short reports. For binaries, or anything over 20 KB, use create_upload_url instead. To change part of an existing file, use edit_file or append_file. With overwrite false, fails if the file already exists.",
    schema: z.object({
      path: z
        .string()
        .describe("Full destination file path, e.g. /Documents/report.md"),
      content: z.string(),
      encoding: z.enum(["utf-8", "base64"]).default("utf-8"),
      overwrite: z.boolean().default(false),
      createParents: z.boolean().default(true),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("write_file");
      const path = ctx.policy.assertPathAllowed(args.path);
      if (path === "/") {
        throw new Error(`"${args.path}" does not end in a file name.`);
      }

      const bytes = new Uint8Array(Buffer.from(args.content, args.encoding));
      await withPathLock(path, () =>
        storeFile(ctx, path, bytes, {
          overwrite: args.overwrite,
          createParents: args.createParents,
          contentType:
            args.encoding === "utf-8" ? TEXT_TYPE : "application/octet-stream",
        }),
      );

      return {
        path,
        bytesWritten: bytes.length,
        size: humanBytes(bytes.length),
        overwrote: args.overwrite,
      };
    },
  }),

  defineTool({
    name: "create_upload_url",
    title: "Get a one-time URL to upload a file",
    description:
      "Creates a one-time URL to upload a file from your own code environment straight to the NAS over HTTPS. Use this instead of write_file for every binary (images, video, audio, PDF, ZIP) and for any file over 20 KB. Steps: 1) get the exact size in bytes and the sha256 of the local file (stat, sha256sum); 2) call this tool; 3) run the returned curl command with the real local path. The server checks size and sha256 before storing anything. The URL works once, even if the upload fails, and expires in minutes: on an error, call this tool again. Requires network access from your environment to the host of upload_url.",
    schema: z.object({
      path: z
        .string()
        .describe("Full destination file path, e.g. /Documents/clip.mp4"),
      size: z.number().int().min(1).describe("Exact file size in bytes"),
      sha256: z
        .string()
        .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hexadecimal characters")
        .describe("SHA-256 of the file, in hex"),
      overwrite: z
        .boolean()
        .default(false)
        .describe("Replace an existing file; checked again when the upload ends"),
      createParents: z.boolean().default(true),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("create_upload_url");
      const path = ctx.policy.assertUploadPathAllowed(args.path);
      if (!ctx.uploads) {
        throw new Error("Uploads are not configured. Set SYNOLOGY_PUBLIC_URL.");
      }
      const state = await assertNotRedirected(ctx, path);
      if (state.exists && state.isDir) {
        throw new Error(`"${path}" is a folder, not a file.`);
      }
      if (state.exists && !args.overwrite) throw new ConflictError(path);

      const { url, token, expiresAt } = ctx.uploads.create({ ...args, path });
      return {
        upload_url: url,
        method: "PUT",
        headers: { [UPLOAD_TOKEN_HEADER]: token },
        expires_at: new Date(expiresAt).toISOString(),
        max_bytes: args.size,
        path,
        curl: `curl -sS -X PUT -H '${UPLOAD_TOKEN_HEADER}: ${token}' -H 'Content-Type: application/octet-stream' -T '/path/to/local/file' '${url}'`,
      };
    },
  }),

  defineTool({
    name: "edit_file",
    title: "Replace text in a file",
    description:
      "Replaces one exact passage of a UTF-8 text file without resending the rest. old_text must appear exactly once, whitespace and line breaks included: add surrounding text to make it unique. Prefer this over write_file to change part of an existing file. Pass expected_sha256 (returned by earlier edits) to refuse the change if someone else modified the file.",
    destructive: true,
    schema: z.object({
      path: z.string().describe("Full file path, e.g. /Documents/notes.md"),
      old_text: z.string().min(1).describe("Exact text to replace"),
      new_text: z.string().describe("Replacement; empty deletes old_text"),
      expected_sha256: EXPECTED_SHA256,
    }),
    handler: (ctx, args) =>
      rewriteText(ctx, "edit_file", args.path, args.expected_sha256, (text) => {
        const at = text.indexOf(args.old_text);
        if (at < 0) {
          const hint = text.includes("\r\n") && args.old_text.includes("\n")
            ? " The file uses Windows line breaks (\\r\\n)."
            : "";
          throw new Error(
            `old_text was not found in the file; nothing was changed.${hint} Read the file and copy the passage exactly.`,
          );
        }
        if (text.indexOf(args.old_text, at + 1) >= 0) {
          throw new Error(
            "old_text appears more than once; nothing was changed. Include more surrounding text so it is unique.",
          );
        }
        return text.slice(0, at) + args.new_text + text.slice(at + args.old_text.length);
      }),
  }),

  defineTool({
    name: "append_file",
    title: "Add text to the end of a file",
    description:
      "Adds text to the end of an existing UTF-8 file without resending its contents. The text is added as is: start it with a line break if the file does not end in one. To create a file, use write_file. Pass expected_sha256 to refuse the change if someone else modified the file.",
    schema: z.object({
      path: z.string().describe("Full file path, e.g. /Documents/log.md"),
      content: z.string().min(1).describe("Text to add at the end"),
      expected_sha256: EXPECTED_SHA256,
    }),
    handler: (ctx, args) =>
      rewriteText(
        ctx,
        "append_file",
        args.path,
        args.expected_sha256,
        (text) => text + args.content,
      ),
  }),

  defineTool({
    name: "rename_file",
    title: "Rename a file or folder",
    description:
      "Renames a file or folder in place without moving it. To relocate an item, use move_files instead.",
    schema: z.object({
      path: z.string(),
      newName: z
        .string()
        .min(1)
        .describe("New name only, not a full path"),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("rename_file");
      const path = ctx.policy.assertPathAllowed(args.path);
      if (args.newName.includes("/")) {
        throw new Error(
          "newName must be a bare name without slashes. Use move_files to relocate an item.",
        );
      }

      const data = await ctx.client.request<{ files: unknown[] }>(
        "SYNO.FileStation.Rename",
        "rename",
        { path: pathParam([path]), name: pathParam([args.newName]) },
      );
      return { renamed: path, to: args.newName, result: data.files };
    },
  }),

  defineTool({
    name: "move_files",
    title: "Move files or folders",
    description:
      "Moves files or folders to another folder on the NAS. Both the sources and the destination must be inside the allowed paths. Waits for the transfer to finish.",
    schema: z.object({
      sourcePaths: z.array(z.string()).min(1).max(100),
      destinationFolder: z.string(),
      overwrite: z.boolean().default(false),
      timeoutSeconds: z.number().int().min(2).max(300).default(60),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("move_files");
      const sources = ctx.policy.assertPathsAllowed(args.sourcePaths);
      const destination = ctx.policy.assertPathAllowed(args.destinationFolder);

      const started = await ctx.client.request<{ taskid: string }>(
        "SYNO.FileStation.CopyMove",
        "start",
        {
          path: pathParam(sources),
          dest_folder_path: destination,
          overwrite: args.overwrite,
          remove_src: true,
        },
      );
      const status = await awaitBackgroundTask(
        ctx,
        "SYNO.FileStation.CopyMove",
        started.taskid,
        args.timeoutSeconds,
      );
      return { moved: sources, destination, status };
    },
  }),

  defineTool({
    name: "copy_files",
    title: "Copy files or folders",
    description:
      "Copies files or folders to another folder on the NAS, leaving the originals in place. Waits for the copy to finish.",
    schema: z.object({
      sourcePaths: z.array(z.string()).min(1).max(100),
      destinationFolder: z.string(),
      overwrite: z.boolean().default(false),
      timeoutSeconds: z.number().int().min(2).max(300).default(60),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("copy_files");
      const sources = ctx.policy.assertPathsAllowed(args.sourcePaths);
      const destination = ctx.policy.assertPathAllowed(args.destinationFolder);

      const started = await ctx.client.request<{ taskid: string }>(
        "SYNO.FileStation.CopyMove",
        "start",
        {
          path: pathParam(sources),
          dest_folder_path: destination,
          overwrite: args.overwrite,
          remove_src: false,
        },
      );
      const status = await awaitBackgroundTask(
        ctx,
        "SYNO.FileStation.CopyMove",
        started.taskid,
        args.timeoutSeconds,
      );
      return { copied: sources, destination, status };
    },
  }),

  defineTool({
    name: "delete_files",
    title: "Delete files or folders",
    description:
      "Permanently deletes files or folders from the NAS. This does not use a recycle bin unless DSM is configured for one, so it is usually irreversible. Requires SYNOLOGY_ALLOW_DELETE=true.",
    destructive: true,
    schema: z.object({
      paths: z.array(z.string()).min(1).max(100),
      timeoutSeconds: z.number().int().min(2).max(300).default(60),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertDeletable("delete_files");
      const paths = ctx.policy.assertPathsAllowed(args.paths);

      const started = await ctx.client.request<{ taskid: string }>(
        "SYNO.FileStation.Delete",
        "start",
        { path: pathParam(paths), recursive: true },
      );
      const status = await awaitBackgroundTask(
        ctx,
        "SYNO.FileStation.Delete",
        started.taskid,
        args.timeoutSeconds,
      );
      return { deleted: paths, status };
    },
  }),

  defineTool({
    name: "compress_files",
    title: "Create an archive",
    description:
      "Compresses files or folders into a ZIP or 7z archive on the NAS, optionally password protected. Useful for bundling many files before sharing them.",
    schema: z.object({
      paths: z.array(z.string()).min(1).max(100),
      destinationArchive: z
        .string()
        .describe("Full path of the archive to create, e.g. /Documents/bundle.zip"),
      format: z.enum(["zip", "7z"]).default("zip"),
      compressionLevel: z
        .enum(["moderate", "store", "fastest", "best"])
        .default("moderate"),
      password: z.string().optional(),
      timeoutSeconds: z.number().int().min(2).max(600).default(120),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("compress_files");
      const paths = ctx.policy.assertPathsAllowed(args.paths);
      const destination = ctx.policy.assertPathAllowed(args.destinationArchive);

      const started = await ctx.client.request<{ taskid: string }>(
        "SYNO.FileStation.Compress",
        "start",
        {
          path: pathParam(paths),
          dest_file_path: destination,
          format: args.format,
          level: args.compressionLevel,
          password: args.password,
        },
      );
      const status = await awaitBackgroundTask(
        ctx,
        "SYNO.FileStation.Compress",
        started.taskid,
        args.timeoutSeconds,
      );
      return { archive: destination, sources: paths, status };
    },
  }),

  defineTool({
    name: "extract_archive",
    title: "Extract an archive",
    description:
      "Extracts a ZIP, 7z, RAR, TAR or GZ archive already stored on the NAS into a destination folder. Supports password protected archives.",
    schema: z.object({
      archivePath: z.string(),
      destinationFolder: z.string(),
      password: z.string().optional(),
      overwrite: z.boolean().default(false),
      timeoutSeconds: z.number().int().min(2).max(600).default(120),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("extract_archive");
      const archive = ctx.policy.assertPathAllowed(args.archivePath);
      const destination = ctx.policy.assertPathAllowed(args.destinationFolder);

      const started = await ctx.client.request<{ taskid: string }>(
        "SYNO.FileStation.Extract",
        "start",
        {
          file_path: archive,
          dest_folder_path: destination,
          password: args.password,
          overwrite: args.overwrite,
        },
      );
      const status = await awaitBackgroundTask(
        ctx,
        "SYNO.FileStation.Extract",
        started.taskid,
        args.timeoutSeconds,
      );
      return { archive, destination, status };
    },
  }),

  defineTool({
    name: "list_archive_contents",
    title: "Inspect an archive",
    description:
      "Lists the files inside an archive on the NAS without extracting it, so you can check what it contains first.",
    readOnly: true,
    idempotent: true,
    schema: z.object({
      archivePath: z.string(),
      password: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    handler: async (ctx, args) => {
      const archive = ctx.policy.assertPathAllowed(args.archivePath);
      const data = await ctx.client.request<{
        items: unknown[];
        total: number;
      }>("SYNO.FileStation.Extract", "list", {
        file_path: archive,
        password: args.password,
        offset: 0,
        limit: args.limit,
      });
      return { archive, total: data.total, items: data.items };
    },
  }),

  defineTool({
    name: "create_sharing_link",
    title: "Create a public sharing link",
    description:
      "Creates a DSM sharing link for a file or folder so it can be handed to someone outside the NAS, or used to transfer a file too large to read inline. Supports an expiry date and a password.",
    schema: z.object({
      paths: z.array(z.string()).min(1).max(50),
      expiresAt: z
        .string()
        .optional()
        .describe("ISO date when the link stops working, e.g. 2026-12-31"),
      password: z.string().optional(),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("create_sharing_link");
      const paths = ctx.policy.assertPathsAllowed(args.paths);

      const data = await ctx.client.request<{ links: unknown[] }>(
        "SYNO.FileStation.Sharing",
        "create",
        {
          path: pathParam(paths),
          password: args.password,
          date_expired: args.expiresAt
            ? new Date(args.expiresAt).toISOString().slice(0, 10)
            : undefined,
        },
      );
      return {
        links: data.links,
        note: "The link only works if DSM is reachable from wherever it is opened.",
      };
    },
  }),

  defineTool({
    name: "list_sharing_links",
    title: "List sharing links",
    description:
      "Lists the DSM sharing links owned by the configured account, including their targets and expiry, so stale public links can be found and revoked.",
    readOnly: true,
    idempotent: true,
    schema: z.object({
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    handler: async (ctx, args) => {
      const data = await ctx.client.request<{
        links: Array<Record<string, unknown>>;
        total: number;
      }>("SYNO.FileStation.Sharing", "list", {
        offset: args.offset,
        limit: args.limit,
      });
      return {
        total: data.total,
        links: (data.links ?? []).map((link) => ({
          ...link,
          expires: isoTime(Number(link.date_expired) || undefined),
        })),
      };
    },
  }),

  defineTool({
    name: "delete_sharing_link",
    title: "Revoke sharing links",
    description:
      "Revokes DSM sharing links by id, immediately cutting off public access. Get the ids from list_sharing_links.",
    destructive: true,
    schema: z.object({
      linkIds: z.array(z.string()).min(1).max(50),
    }),
    handler: async (ctx, args) => {
      ctx.policy.assertWritable("delete_sharing_link");
      await ctx.client.request("SYNO.FileStation.Sharing", "delete", {
        id: args.linkIds.join(","),
      });
      return { revoked: args.linkIds };
    },
  }),
];
