import { describe, expect, it } from "vitest";
import { parseBearerToken } from "./bearer";

const ctxWith = (authorization?: string) =>
  ({
    req: {
      header: (name: string) =>
        name.toLowerCase() === "authorization" ? authorization : undefined,
    },
  }) as never as Parameters<typeof parseBearerToken>[0];

describe("parseBearerToken", () => {
  it("parses a classic Bearer header", () => {
    expect(parseBearerToken(ctxWith("Bearer abc.def"))).toBe("abc.def");
  });

  it("is case-insensitive on the scheme", () => {
    expect(parseBearerToken(ctxWith("bearer abc"))).toBe("abc");
  });

  it("parses HTTP Basic and takes the password as the token (OpenTofu http backend)", () => {
    const encoded = Buffer.from("openship:my-secret-token").toString("base64");
    expect(parseBearerToken(ctxWith(`Basic ${encoded}`))).toBe("my-secret-token");
  });

  it("keeps colons inside the password intact", () => {
    const encoded = Buffer.from("openship:to:ken:with:colons").toString("base64");
    expect(parseBearerToken(ctxWith(`Basic ${encoded}`))).toBe("to:ken:with:colons");
  });

  it("refuses Basic without a password half", () => {
    const encoded = Buffer.from("just-a-user").toString("base64");
    expect(parseBearerToken(ctxWith(`Basic ${encoded}`))).toBeNull();
  });

  it("returns null for other schemes, malformed base64, and missing headers", () => {
    expect(parseBearerToken(ctxWith("Digest abc"))).toBeNull();
    expect(parseBearerToken(ctxWith("Basic !!!not-base64!!!"))).toBeNull();
    expect(parseBearerToken(ctxWith(undefined))).toBeNull();
  });
});
