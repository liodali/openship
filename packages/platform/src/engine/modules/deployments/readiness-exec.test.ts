import { describe, expect, it } from "vitest";
import { buildProbeCommand } from "./readiness-exec";

describe("buildProbeCommand", () => {
  it("prefers HTTP-capable tools when a path is gated", () => {
    const cmd = buildProbeCommand(8000, "/healthz", 3);
    const firstHttp = cmd.indexOf("curl");
    const firstTcp = cmd.indexOf("nc ");
    expect(firstHttp).toBeGreaterThanOrEqual(0);
    expect(firstTcp).toBeGreaterThan(firstHttp);
    expect(cmd).toContain("http://127.0.0.1:8000/healthz");
    expect(cmd).toContain("-m 3");
  });

  it("prefers TCP tools for a bare-TCP gate", () => {
    const cmd = buildProbeCommand(3306, undefined, 3);
    const firstTcp = cmd.indexOf("nc ");
    const firstHttp = cmd.indexOf("curl");
    expect(firstTcp).toBeGreaterThanOrEqual(0);
    expect(firstHttp).toBeGreaterThan(firstTcp);
    expect(cmd).toContain("nc -z -w 3 127.0.0.1 3306");
    // The bash /dev/tcp fallback dials the same port.
    expect(cmd).toContain("/dev/tcp/127.0.0.1/3306");
  });

  it("always ends with a recognizable no-tool marker and exit 127", () => {
    const cmd = buildProbeCommand(80, "/", 2);
    expect(cmd).toContain("OPENSHIP_PROBE_NO_TOOL");
    expect(cmd).toContain("exit 127");
  });
});
