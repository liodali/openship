import type { Context } from "hono";

/**
 * Parse a `Authorization: Bearer <token>` header — and, for OpenTofu's http
 * state backend (which authenticates with HTTP Basic where the password IS
 * the token), also `Authorization: Basic <base64(user:token)>`.
 *
 * Single source of truth for both the auth middleware and the MCP endpoint —
 * the parsing must stay identical so a token authenticates the same way on
 * every route. Basic adds no new trust: the credential is validated
 * downstream by exactly the same token lookup a Bearer would go through; only
 * the transport is wider. Browsers keep using cookies (a Basic header from a
 * browser context is still rejected by the bearer-specific guards).
 */
export function parseBearerToken(c: Context): string | null {
  const raw = c.req.header("authorization") ?? c.req.header("Authorization");
  if (!raw) return null;
  const m = /^bearer\s+(.+)$/i.exec(raw.trim());
  if (m) return m[1]!.trim();
  const b = /^basic\s+(.+)$/i.exec(raw.trim());
  if (b) {
    try {
      const decoded = Buffer.from(b[1], "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      // Basic is user:password — the password half is the credential.
      return idx >= 0 ? decoded.slice(idx + 1) || null : null;
    } catch {
      return null;
    }
  }
  return null;
}
