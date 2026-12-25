/**
 * OpenTofu remote state — mounted at /api/tofu-state in app.ts.
 *
 * Speaks the built-in `http` backend protocol (see OpenTofu docs), with the
 * lock/unlock operations on distinct POST paths — the backend's methods are
 * configurable precisely so servers don't need exotic HTTP verbs, which also
 * keeps the routes friendly to edge proxies:
 *   GET    /:projectId          → the state document (404 when none)
 *   POST   /:projectId          → replace it (?ID=<lock id> when locked)
 *   DELETE /:projectId          → purge (rare, deliberate, project admin)
 *   POST   /:projectId/lock     → acquire; 423 + holder info when taken
 *   POST   /:projectId/unlock   → release on an exact ID match; 409 otherwise
 *
 * A state file is the receipt of everything OpenTofu created — as powerful as
 * the project itself — so the tags are exactly the project ones: read for the
 * GET, write for updates and locks, admin for the purge. A scoped token with
 * project admin therefore manages its project's state and nothing else.
 */

import { Hono } from "hono";
import { secureRouter } from "../../lib/secure-router";
import * as ctrl from "./tofu-state.controller";

const r = secureRouter(new Hono(), {
  module: "tofu-state",
  basePath: "/api/tofu-state",
  // One classification for the module: every route here is the OpenTofu `http`
  // backend's wire protocol, spoken by the OpenTofu CLI — never a user operation.
  mcpExcluded:
    "OpenTofu `http` remote-state backend protocol, driven by the OpenTofu CLI over its own lock/unlock methods.",
});

r.get("/:id", { tag: "project:read", readOnly: true }, ctrl.get);
r.post("/:id", { tag: "project:write", auditHandledByOperation: true }, ctrl.update);
r.delete("/:id", { tag: "project:admin" }, ctrl.purge);
r.post("/:id/lock", { tag: "project:write" }, ctrl.lock);
r.post("/:id/unlock", { tag: "project:write" }, ctrl.unlock);

export const tofuStateRoutes = r.hono;
