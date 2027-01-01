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
 */
export interface StoredPart {
  data: Uint8Array;
  etag: string;
}

interface InFlightUpload {
  projectId: string;
  key: string;
  initiatedAt: number;
  parts: Map<number, StoredPart>;
}

const uploads = new Map<string, InFlightUpload>();

/** Bound the store: abandoned uploads expire, and the oldest evict at capacity. */
const MAX_IN_FLIGHT = 512;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sweep(now = Date.now()): void {
  for (const [id, upload] of uploads) {
    if (now - upload.initiatedAt > TTL_MS) uploads.delete(id);
  }
}

/** Open an upload for one project's object key. */
export function initiateUpload(projectId: string, key: string): { uploadId: string } {
  sweep();
  if (uploads.size >= MAX_IN_FLIGHT) {
    let oldest: string | undefined;
    for (const [id, upload] of uploads) {
      if (oldest === undefined || upload.initiatedAt < uploads.get(oldest)!.initiatedAt) oldest = id;
    }
    if (oldest !== undefined) uploads.delete(oldest);
  }
  const uploadId = `pulu-${randomUUID()}`;
  uploads.set(uploadId, { projectId, key, initiatedAt: Date.now(), parts: new Map() });
  return { uploadId };
}

/** Store one uploaded part. false when the upload is unknown or not this project's. */
export function putPart(
  projectId: string,
  uploadId: string,
  partNumber: number,
  data: Uint8Array,
): StoredPart | null {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return null;
  const etag = createHash("sha256").update(data).digest("hex");
  upload.parts.set(partNumber, { data, etag });
  return { data, etag };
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
 * the upload.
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
 * Release the upload after its bytes are durably stored. Re-running Complete
 * before this point is safe (assembly is pure; the object write is an
 * idempotent upsert), and after it the upload is gone exactly like S3's.
 */
export function finalizeUpload(projectId: string, uploadId: string): boolean {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return false;
  uploads.delete(uploadId);
  return true;
}

/** Drop an upload's parts. false when the upload is unknown or not this project's. */
export function abortUpload(projectId: string, uploadId: string): boolean {
  const upload = uploads.get(uploadId);
  if (!upload || upload.projectId !== projectId) return false;
  uploads.delete(uploadId);
  return true;
}
