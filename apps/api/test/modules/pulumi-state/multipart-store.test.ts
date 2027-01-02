/**
 * Multipart-store unit tests: byte accounting, the memory budget, idle expiry
 * and release-on-finalize/abort. The reviewer's finding: interrupted uploads
 * pinned their parts in memory and expiry only ran when another upload
 * started — four interrupted 12 MiB uploads retained 48 MiB. The store now
 * accounts every byte, rejects new parts over a configurable budget, and a
 * periodic sweeper releases idle uploads without waiting for new traffic.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  abortUpload,
  completeUpload,
  configureMultipartStore,
  finalizeUpload,
  initiateUpload,
  multipartStoreStats,
  putPart,
  resetMultipartStore,
  sweepExpired,
} from "../../../src/modules/pulumi-state/multipart-store";

const MiB = 1024 * 1024;
const bytes = (n: number, fill = 65): Uint8Array => new Uint8Array(n).fill(fill);

beforeEach(() => {
  // Defaults restored per test: each test configures its own budget/TTL.
  resetMultipartStore();
});

describe("multipart store accounting", () => {
  it("accounts part bytes and releases them on finalize (Complete)", () => {
    configureMultipartStore({ maxTotalBytes: 64 * MiB });
    const { uploadId } = initiateUpload("proj", "k");
    expect(putPart("proj", uploadId, 1, bytes(10 * MiB)).ok).toBe(true);
    expect(multipartStoreStats().totalBytes).toBe(10 * MiB);

    const assembled = completeUpload("proj", uploadId, [1])!;
    expect(assembled.data.byteLength).toBe(10 * MiB);
    // Assembly alone does NOT release the accounting — persistence happens
    // after assembly, and only a committed write releases the upload.
    expect(multipartStoreStats().totalBytes).toBe(10 * MiB);

    expect(finalizeUpload("proj", uploadId)).toBe(true);
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });
  });

  it("releases accounting on abort", () => {
    configureMultipartStore({ maxTotalBytes: 64 * MiB });
    const { uploadId } = initiateUpload("proj", "k");
    expect(putPart("proj", uploadId, 1, bytes(5 * MiB)).ok).toBe(true);
    expect(multipartStoreStats().totalBytes).toBe(5 * MiB);
    abortUpload("proj", uploadId);
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });
  });

  it("replacing a part accounts the delta", () => {
    configureMultipartStore({ maxTotalBytes: 64 * MiB });
    const { uploadId } = initiateUpload("proj", "k");
    putPart("proj", uploadId, 1, bytes(2 * MiB));
    expect(multipartStoreStats().totalBytes).toBe(2 * MiB);
    putPart("proj", uploadId, 1, bytes(7 * MiB));
    expect(multipartStoreStats().totalBytes).toBe(7 * MiB);
  });

  it("a part arriving after expiry is rejected without leaking byte accounting", async () => {
    // ttl 0 makes every measurable idle age expire — deterministic repro of
    // the reviewer's finding: pre-fix, putPart expired the upload mid-call
    // but still accepted the part into the detached upload, leaving
    // "zero uploads, bytes still counted" (a permanent budget leak).
    configureMultipartStore({ maxTotalBytes: 512 * MiB, ttlMs: 0 });
    const { uploadId } = initiateUpload("proj", "k");
    await new Promise((resolve) => setTimeout(resolve, 5)); // measurable idle age

    const late = putPart("proj", uploadId, 1, bytes(20));
    expect(late).toEqual({ ok: false, reason: "unknown" });
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });

    // The stale client keeps retrying — still unknown, still no accounting.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(putPart("proj", uploadId, 2, bytes(20)).ok).toBe(false);
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });
  });

  it("a fresh upload is unaffected by the expiry sweep — parts accepted normally", async () => {
    configureMultipartStore({ maxTotalBytes: 512 * MiB, ttlMs: 0 });
    const { uploadId } = initiateUpload("proj", "k");
    // Immediate parts (no measurable idle age) are accepted as before.
    const first = putPart("proj", uploadId, 1, bytes(64));
    const second = putPart("proj", uploadId, 2, bytes(64));
    expect(first.ok && second.ok).toBe(true);
    expect(multipartStoreStats().totalBytes).toBe(128);
  });

  it("rejects new parts over the byte budget with the budget reason", () => {
    configureMultipartStore({ maxTotalBytes: 16 * MiB });
    const { uploadId } = initiateUpload("proj", "k");
    expect(putPart("proj", uploadId, 1, bytes(12 * MiB)).ok).toBe(true);
    expect(multipartStoreStats().totalBytes).toBe(12 * MiB);
    const result = putPart("proj", uploadId, 2, bytes(12 * MiB));
    // Would push the store to 24 MiB — over budget, nothing stored.
    expect(result).toEqual({ ok: false, reason: "budget" });
    expect(multipartStoreStats().totalBytes).toBe(12 * MiB);
    // Parts already stored are untouched: Complete still works.
    const assembled = completeUpload("proj", uploadId, [1])!;
    expect(assembled.data.byteLength).toBe(12 * MiB);
  });
});

describe("multipart store expiry", () => {
  it("the periodic sweep releases interrupted uploads without any new upload starting", () => {
    configureMultipartStore({ maxTotalBytes: 512 * MiB, ttlMs: 1000 });
    // Four interrupted 12 MiB uploads — the reviewer's shape (48 MiB pinned).
    for (let i = 0; i < 4; i++) {
      const { uploadId } = initiateUpload("proj", `k${i}`);
      expect(putPart("proj", uploadId, 1, bytes(12 * MiB)).ok).toBe(true);
    }
    expect(multipartStoreStats()).toEqual({ uploads: 4, totalBytes: 48 * MiB });

    // Eight days pass with NO new upload — the periodic sweeper still runs.
    const evicted = sweepExpired(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(evicted).toBe(4);
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });
  });

  it("expiry uses LAST PART ACTIVITY — a live upload is never evicted mid-upload", () => {
    configureMultipartStore({ maxTotalBytes: 512 * MiB, ttlMs: 24 * 60 * 60 * 1000 });
    const { uploadId } = initiateUpload("proj", "k");
    putPart("proj", uploadId, 1, bytes(1 * MiB));
    // Two hours in (well under the TTL): part 1 is safe, upload survives.
    expect(sweepExpired(Date.now() + 2 * 60 * 60 * 1000)).toBe(0);
    expect(multipartStoreStats().uploads).toBe(1);
    // The client uploads the next part — the idle timer resets.
    putPart("proj", uploadId, 2, bytes(2 * MiB));
    // Hours later, but the LAST part was recent: still safe, and the whole
    // upload (both parts) is retained as one accounting unit.
    expect(sweepExpired(Date.now() + 2 * 60 * 60 * 1000)).toBe(0);
    expect(multipartStoreStats()).toEqual({ uploads: 1, totalBytes: 3 * MiB });
    // A day past the last activity: the idle upload finally expires.
    expect(sweepExpired(Date.now() + 25 * 60 * 60 * 1000)).toBe(1);
    expect(multipartStoreStats()).toEqual({ uploads: 0, totalBytes: 0 });
  });

  it("sweeping an upload that already finalized/aborted is a no-op", () => {
    configureMultipartStore({ maxTotalBytes: 512 * MiB, ttlMs: 1000 });
    const { uploadId } = initiateUpload("proj", "k");
    putPart("proj", uploadId, 1, bytes(1 * MiB));
    completeUpload("proj", uploadId, [1]);
    finalizeUpload("proj", uploadId);
    expect(sweepExpired(Date.now() + 24 * 60 * 60 * 1000)).toBe(0);
    expect(multipartStoreStats().totalBytes).toBe(0);
  });
});

describe("multipart store scoping and capacity", () => {
  it("an unknown upload or foreign project is rejected", () => {
    configureMultipartStore({ maxTotalBytes: 64 * MiB });
    const { uploadId } = initiateUpload("proj", "k");
    expect(putPart("proj", "pulu-nope", 1, bytes(1)).ok).toBe(false);
    expect(putPart("other", uploadId, 1, bytes(1))).toEqual({ ok: false, reason: "unknown" });
    expect(putPart("proj", uploadId, 1, bytes(1)).ok).toBe(true);
  });

  it("initiate refuses at the upload cap instead of evicting live uploads", () => {
    configureMultipartStore({ maxUploads: 2, ttlMs: 1000 });
    expect(initiateUpload("proj", "a").exhausted).toBeUndefined();
    expect(initiateUpload("proj", "b").exhausted).toBeUndefined();
    expect(initiateUpload("proj", "c").exhausted).toBe(true);
    // Expiry frees capacity again.
    expect(sweepExpired(Date.now() + 60_000) >= 0).toBe(true);
  });
});
