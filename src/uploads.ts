import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { UploadConfig } from "./config.js";
import { ConflictError, assertNotRedirected, storeFile, withPathLock } from "./files.js";
import { PolicyError } from "./security.js";
import { type ToolContext, humanBytes } from "./tool.js";

export const UPLOAD_TOKEN_HEADER = "x-upload-token";
const ID_PATTERN = /^[0-9a-f]{32}$/;
const PART_PATTERN = /^[0-9a-f]{32}\.part$/;
const MAX_PENDING = 100;
const MAX_CONCURRENT = 2;
const ORPHAN_AGE_MS = 60 * 60 * 1000;
/** A client that sends nothing for this long is treated as gone. */
const IDLE_TIMEOUT_MS = 60_000;

export type UploadRequest = {
  path: string;
  size: number;
  sha256: string;
  overwrite: boolean;
  createParents: boolean;
};

type Ticket = UploadRequest & {
  /** Only the hash is kept; the token itself exists in the tool result alone. */
  tokenHash: Buffer;
  expiresAt: number;
  used: boolean;
};

class UploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sha256 = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

/** One-time upload tickets and the HTTP endpoint that redeems them. */
export class UploadManager {
  private readonly tickets = new Map<string, Ticket>();
  private readonly active = new Set<string>();
  private recentRequests: number[] = [];
  private sweeper?: NodeJS.Timeout;

  constructor(readonly config: UploadConfig) {}

  /** Clears leftovers of a previous run and keeps clearing expired state. */
  async start(): Promise<void> {
    await mkdir(this.config.tempDir, { recursive: true, mode: 0o700 });
    await this.sweep(0);
    this.sweeper = setInterval(() => {
      void this.sweep(ORPHAN_AGE_MS).catch(() => undefined);
    }, 60_000);
    this.sweeper.unref();
  }

  stop(): void {
    clearInterval(this.sweeper);
  }

  async sweep(minAgeMs: number): Promise<void> {
    const now = Date.now();
    for (const [id, ticket] of this.tickets) {
      // Kept one extra lifetime so late callers learn why the link is dead.
      if (ticket.expiresAt + this.config.ttlMs < now) this.tickets.delete(id);
    }
    for (const name of await readdir(this.config.tempDir)) {
      if (!PART_PATTERN.test(name) || this.active.has(name.slice(0, 32))) continue;
      const file = join(this.config.tempDir, name);
      const info = await stat(file).catch(() => null);
      if (info && now - info.mtimeMs >= minAgeMs) await rm(file, { force: true });
    }
  }

  create(request: UploadRequest) {
    if (request.size > this.config.maxBytes) {
      throw new Error(
        `The file is ${humanBytes(request.size)}, above the upload limit of ${humanBytes(this.config.maxBytes)}. Raise SYNOLOGY_UPLOAD_MAX_BYTES to allow it.`,
      );
    }
    const now = Date.now();
    const pending = [...this.tickets.values()].filter(
      (t) => !t.used && t.expiresAt > now,
    ).length;
    if (pending >= MAX_PENDING) {
      throw new Error(
        "Too many upload URLs are pending. Use them or wait for them to expire.",
      );
    }
    const id = randomBytes(16).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + this.config.ttlMs;
    this.tickets.set(id, {
      ...request,
      sha256: request.sha256.toLowerCase(),
      tokenHash: sha256(token),
      expiresAt,
      used: false,
    });
    return { url: `${this.config.publicUrl}/upload/${id}`, token, expiresAt };
  }

  /** Returns the upload id if the request path belongs to this endpoint. */
  static matchPath(path: string): string | null {
    return /(?:^|\/)upload\/([^/]+)$/.exec(path)?.[1] ?? null;
  }

  async handle(
    ctx: ToolContext,
    id: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      this.checkRate();
      if (req.method !== "PUT") {
        res.setHeader("allow", "PUT");
        throw new UploadError(405, "method_not_allowed", "Use PUT with the raw file as the body.");
      }
      const ticket = this.redeem(id, req.headers[UPLOAD_TOKEN_HEADER]);
      const result = await this.receive(ctx, id, ticket, req);
      respond(req, res, 201, { ok: true, ...result });
      console.error(`[upload] stored ${result.size} bytes`);
    } catch (error) {
      const failure = toUploadError(error);
      console.error(`[upload] rejected: ${failure.status} ${failure.code}`);
      respond(req, res, failure.status, {
        ok: false,
        error: failure.code,
        message: failure.message,
      });
    }
  }

  /** Global rather than per client: behind the proxy every client shares an IP. */
  private checkRate(): void {
    const now = Date.now();
    this.recentRequests = this.recentRequests.filter((t) => now - t < 60_000);
    if (this.recentRequests.length >= this.config.ratePerMinute) {
      throw new UploadError(429, "rate_limited", "Too many upload requests. Wait a minute and retry with the same URL.");
    }
    this.recentRequests.push(now);
    if (this.active.size >= MAX_CONCURRENT) {
      throw new UploadError(429, "busy", "Other uploads are in progress. Retry shortly with the same URL.");
    }
  }

  /** Synchronous on purpose: two simultaneous requests cannot both pass. */
  private redeem(id: string, header: string | string[] | undefined): Ticket {
    const token = typeof header === "string" ? header : "";
    if (!token) {
      throw new UploadError(401, "token_missing", `Send the token in the ${UPLOAD_TOKEN_HEADER} header.`);
    }
    const ticket = ID_PATTERN.test(id) ? this.tickets.get(id) : undefined;
    if (!ticket) {
      throw new UploadError(410, "token_expired", "This upload URL is unknown or has expired. Call create_upload_url again.");
    }
    if (!timingSafeEqual(sha256(token), ticket.tokenHash)) {
      throw new UploadError(401, "token_invalid", "The upload token is not valid for this URL.");
    }
    if (ticket.used) {
      throw new UploadError(410, "token_used", "This upload URL was already used. Call create_upload_url again.");
    }
    if (ticket.expiresAt <= Date.now()) {
      throw new UploadError(410, "token_expired", "This upload URL has expired. Call create_upload_url again.");
    }
    ticket.used = true;
    this.active.add(id);
    return ticket;
  }

  private async receive(
    ctx: ToolContext,
    id: string,
    ticket: Ticket,
    req: IncomingMessage,
  ): Promise<{ path: string; size: number; sha256: string; overwrote: boolean }> {
    const temp = join(this.config.tempDir, `${id}.part`);
    try {
      const declared = req.headers["content-length"];
      if (declared !== undefined) checkSize(Number(declared), ticket.size);

      const hash = createHash("sha256");
      let received = 0;
      const file = await open(temp, "wx", 0o600);
      req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error("idle")));
      try {
        // Leaving the loop must not destroy the socket, or the client would
        // see a dropped connection instead of the error response.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          received += (chunk as Buffer).length;
          if (received > ticket.size) checkSize(received, ticket.size);
          hash.update(chunk as Buffer);
          await file.writeFile(chunk as Buffer);
        }
      } catch (error) {
        if (error instanceof UploadError) throw error;
        if (req.destroyed && !req.complete) {
          throw new UploadError(400, "upload_interrupted", "The connection closed before the whole file arrived. Call create_upload_url again.");
        }
        throw error;
      } finally {
        req.setTimeout(0);
        await file.close();
      }

      checkSize(received, ticket.size);
      const digest = hash.digest("hex");
      if (digest !== ticket.sha256) {
        throw new UploadError(422, "sha256_mismatch", `The received file has sha256 ${digest}, not the declared ${ticket.sha256}.`);
      }

      const { replaced } = await withPathLock(ticket.path, async () => {
        ctx.policy.assertWritable("create_upload_url");
        ctx.policy.assertUploadPathAllowed(ticket.path);
        await assertNotRedirected(ctx, ticket.path);
        return storeFile(ctx, ticket.path, { filePath: temp, size: received }, {
          overwrite: ticket.overwrite,
          createParents: ticket.createParents,
          contentType: "application/octet-stream",
        });
      });
      return { path: ticket.path, size: received, sha256: digest, overwrote: replaced };
    } finally {
      await rm(temp, { force: true });
      this.active.delete(id);
    }
  }
}

function checkSize(actual: number, expected: number): void {
  if (actual > expected) {
    throw new UploadError(413, "size_exceeded", `The body is larger than the declared ${expected} bytes.`);
  }
  if (actual !== expected) {
    throw new UploadError(400, "size_mismatch", `The body is ${actual} bytes, not the declared ${expected}.`);
  }
}

function toUploadError(error: unknown): UploadError {
  if (error instanceof UploadError) return error;
  if (error instanceof ConflictError) return new UploadError(409, "file_exists", error.message);
  if (error instanceof PolicyError) return new UploadError(403, "path_refused", error.message);
  if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") {
    return new UploadError(507, "no_space", "The server has no space left for temporary files.");
  }
  return new UploadError(502, "storage_failed", error instanceof Error ? error.message : String(error));
}

function respond(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  if (res.destroyed) return;
  const payload = JSON.stringify(body);
  const unread = !req.complete;
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...(unread ? { connection: "close" } : {}),
  });
  res.end(payload);
  if (unread) {
    // Discard briefly so the client reads the answer, then cut it off.
    req.on("error", () => undefined);
    req.resume();
    setTimeout(() => req.destroy(), 2000).unref();
  }
}
