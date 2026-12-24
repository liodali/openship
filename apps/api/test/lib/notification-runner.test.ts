import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The notification runner's timer tick (#32-class backpressure): queued sends
 * are durable, so under CPU/loop saturation the tick must SKIP cleanly — and
 * resume the moment pressure clears. A skipped tick must never throw: the
 * interval callback runs outside any error handler, so an exception here would
 * reach Node's fatal uncaughtException path and take the API down.
 */

const h = vi.hoisted(() => ({
  claimQueued: vi.fn(async () => []),
  cpuSaturated: false,
  loopSaturated: false,
}));

vi.mock("@repo/db", () => ({
  repos: {
    notificationDelivery: {
      claimQueued: (...args: unknown[]) => h.claimQueued(...(args as [number])),
    },
  },
}));

vi.mock("@repo/platform/engine/lib/event-loop-pressure", () => ({
  isCpuSaturated: () => h.cpuSaturated,
  isLoopSaturated: () => h.loopSaturated,
}));

import {
  startNotificationRunner,
  stopNotificationRunner,
} from "@repo/platform/engine/lib/notification-workers";

describe("notification runner tick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.claimQueued.mockClear();
    h.cpuSaturated = false;
    h.loopSaturated = false;
  });

  afterEach(async () => {
    await stopNotificationRunner();
    vi.useRealTimers();
  });

  it("claims the queue on a healthy tick", async () => {
    startNotificationRunner(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.claimQueued).toHaveBeenCalledTimes(1);
  });

  it("skips ticks under CPU pressure without throwing", async () => {
    h.cpuSaturated = true;
    startNotificationRunner(5000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.claimQueued).not.toHaveBeenCalled();
  });

  it("skips ticks under loop saturation without throwing", async () => {
    h.loopSaturated = true;
    startNotificationRunner(5000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.claimQueued).not.toHaveBeenCalled();
  });

  it("resumes ticking once pressure clears", async () => {
    h.cpuSaturated = true;
    startNotificationRunner(5000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.claimQueued).not.toHaveBeenCalled();
    h.cpuSaturated = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.claimQueued).toHaveBeenCalledTimes(1);
  });
});
