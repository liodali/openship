import { createHash, randomUUID } from "node:crypto";

/**
 * In-flight multipart uploads for the S3 state backend.
 *
 * S3 semantics reproduced here: the parts of an in-progress multipart upload
 * are NOT objects — they are invisible to ListObjects until Complete assembles
 * them, and they disappear on Abort. Parts therefore live in process memory
 * (completed uploads persist through the ordinary object pipeline); a process
 * restart mid-upload loses the parts and the client sees the failure and
 * re-uploads — the same shape as an S3 abort. Scoped to the self-hosted
 * single-process deployment the state backend targets.
 *
 * Memory is bounded and accounted:
 *   - every stored part is counted, and the count is released on Complete
 *     (finalize), Abort, part replacement, and expiry;
 *   - the total byte budget (`PULUMI_STATE_MULTIPART_MAX_BYTES`, default
 *     256 MiB) rejects NEW parts with an S3 `SlowDown` error instead of
 *     evicting someone else's live upload;
 *   - idle uploads expire (24 h since their last part) and a periodic sweeper
 *     (every 10 minutes, unref'd) releases them even when no new upload ever
 *     starts — interrupted uploads cannot pin memory indefinitely.
 */
export interface StoredPart {
  data: Uint8Array;
  etag: string;
}

interface InFlightUpload {
  projectId: string;
  key: string;
  initiatedAt: number;
  lastActivityAt: number;
  bytes: number;
  parts: Map<number, StoredPart>;
}

export type PutPartResult =
  | { ok: true; etag: string }
  | { ok: false; reason: "unknown" | "budget" };

const uploads = new Map<string, InFlightUpload>();
let totalBytes = 0;

const MIB = 1024 * 1024;
const DEFAULTS = {
  /** Hard ceiling on combined in-flight part bytes. */
  maxTotalBytes: 256 * MIB,
  /** Ceiling on simultaneously in-flight uploads. */
  maxUploads: 512,
  /** Idle lifetime of an upload: past this the sweeper releases its parts. */
  ttlMs: 24 * 60 * 60 * 1000,
  /** How often the periodic expiry sweeper runs. */
  sweepIntervalMs: 10 * 60 * 1000,
};

let config = { ...DEFAULTS };
let sweeperStarted = false;

/** env ints: positive integers fall back to the default on garbage. */
function envPositiveInt(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

config.maxTotalBytes = envPositiveInt("PULUMI_STATE_MULTIPART_MAX_BYTES", config.maxTotalBytes);

function ensureSweeper(): void {
  if (sweeperStarted) return;
  sweeperStarted = true;
  const timer = setInterval(() => sweepExpired(), config.sweepIntervalMs);
  // Never keep the process alive for the sweeper.
  timer.unref?.();
}

/** Release every upload idle past the TTL. Returns the number of uploads evicted. */
export function sweepExpired(now = Date.now()): number {
  let evicted = 0;
  for (const [id, upload] of uploads) {
    if (now - upload.lastActivityAt > config.ttlMs) {
      totalBytes -= upload.bytes;
      uploads.delete(id);
      evicted++;
    }
  }
  return evicted;
}

/** Test/operations hook: current in-flight upload count and accounted bytes. */
export function multipartStoreStats(): { uploads: number; totalBytes: number } {
  return { uploads: uploads.size, totalBytes };
}

/** Replace the configuration (tests; operational tuning). Triggers a sweep. */
export function configureMultipartStore(partial: {
  maxTotalBytes?: number;
  maxUploads?: number;
  ttlMs?: number;
  sweepIntervalMs?: number;
}): void {
  config = { ...config, ...partial };
  sweepExpired();
}

/** Clear every upload and reset accounting + configuration to defaults (tests). */
export function resetMultipartStore(): void {
  uploads.clear();
  totalBytes = 0;
  config = { ...DEFAULTS, maxTotalBytes: envPositiveInt("PULUMI_STATE_MULTIPART_MAX_BYTES", DEFAULTS.maxTotalBytes) };
}

/** Open an upload for one project's object key. */
export function initiateUpload(
  projectId: string,
  key: string,
): { uploadId: string } | { exhausted: true } {
  ensureSweeper();
  sweepExpired();
  // At the upload cap with nothing expired: refuse rather than evict another
  // client's live upload out from under its retry.
  if (uploads.size >= config.maxUploads) return { exhausted: true };
  const uploadId = `pulu-${randomUUID()}`;
  uploads.set(uploadId, { projectId, key, initiatedAt: Date.now(), lastActivityAt: Date.now(), bytes: 0, parts: new Map() });
  return { uploadId };
}

/** Store one uploaded part. Unknown upload → "unknown"; over budget → "budget". */
export function putPart(
  projectId: string,
  uploadId: string,
  partNumber: number,
  data: Uint8Array,
): PutPartResult {
  // Sweep FIRST: an upload idle past the TTL must be gone (and its bytes
  // released) before a late part is accepted — accepting into a detached
  // upload would leak the byte accounting forever (abort and the sweeper
  // could no longer reach it).
  sweepExpired();
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return { ok: false, reason: "unknown" };
  const replaced = upload.parts.get(partNumber);
  const delta = data.byteLength - (replaced?.data.byteLength ?? 0);
  if (delta > 0 && totalBytes + delta > config.maxTotalBytes) {
    // Never evict a live upload to fit a new part: over budget is a SlowDown.
    return { ok: false, reason: "budget" };
  }
  const etag = createHash("sha256").update(data).digest("hex");
  upload.parts.set(partNumber, { data, etag });
  upload.bytes += delta;
  totalBytes += delta;
  upload.lastActivityAt = Date.now();
  return { ok: true, etag };
}

export interface ListedPart {
  partNumber: number;
  etag: string;
  size: number;
}

/** The stored parts of one upload, ascending by part number. */
export function listParts(projectId: string, uploadId: string): ListedPart[] | null {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return null;
  return [...upload.parts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([partNumber, part]) => ({ partNumber, etag: part.etag, size: part.data.byteLength }));
}

export interface CompletedUpload {
  data: Uint8Array;
  etag: string;
  partCount: number;
}

/**
 * Assemble the upload from the client's part list (must be ascending and fully
 * uploaded — S3's CompleteMultipartUpload contract) WITHOUT releasing anything:
 * persistence happens after assembly, and if that write fails the AWS SDK
 * retries the very same Complete request — which must still find the parts.
 * Only `finalizeUpload` (called once the object is durably stored) releases
 * the upload and its accounting.
 *
 * Returns null when the upload is unknown or not this project's (NoSuchUpload);
 * a malformed part list also yields null (the caller's 400/404 surface).
 */
export function completeUpload(
  projectId: string,
  uploadId: string,
  orderedPartNumbers: readonly number[],
): CompletedUpload | null {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return null;
  for (let i = 1; i < orderedPartNumbers.length; i++) {
    if (orderedPartNumbers[i]! <= orderedPartNumbers[i - 1]!) return null; // not ascending
  }
  const chunks: Uint8Array[] = [];
  for (const partNumber of orderedPartNumbers) {
    const part = upload.parts.get(partNumber);
    if (!part) return null; // S3 InvalidPart surface
    chunks.push(part.data);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    data,
    // AWS-style: a multipart object's ETag carries the part count as a suffix.
    etag: `${createHash("sha256").update(data).digest("hex")}-${orderedPartNumbers.length}`,
    partCount: orderedPartNumbers.length,
  };
}

/**
 * Release the upload after its bytes are durably stored — both the upload and
 * its accounted bytes. Re-running Complete before this point is safe (assembly
 * is pure; the object write is an idempotent upsert), and after it the upload
 * is gone exactly like S3's.
 */
export function finalizeUpload(projectId: string, uploadId: string): boolean {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return false;
  totalBytes -= upload.bytes;
  uploads.delete(uploadId);
  return true;
}

/** Drop an upload's parts (and their accounting). Idempotent like S3's Abort. */
export function abortUpload(projectId: string, uploadId: string): boolean {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return false;
  totalBytes -= upload.bytes;
  uploads.delete(uploadId);
  return true;
}
