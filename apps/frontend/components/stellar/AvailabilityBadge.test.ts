import { describe, expect, test } from "bun:test";
import type { ProviderAvailability } from "contracts";
import { availabilityBadgeView } from "./AvailabilityBadge";

function availability(overrides: Partial<ProviderAvailability> = {}): ProviderAvailability {
  return {
    windowHours: 24,
    probeCount: 10,
    successCount: 10,
    uptimeRatio: 1,
    p50LatencyMs: 50,
    p95LatencyMs: 90,
    challengeMismatchCount: 0,
    lastProbeAt: "2026-06-30T12:00:00.000Z",
    lastSuccessAt: "2026-06-30T12:00:00.000Z",
    lastStatus: "ok",
    lastHttpStatus: 402,
    lastLatencyMs: 50,
    ...overrides,
  };
}

describe("availabilityBadgeView", () => {
  test("neutral when no probes have run yet", () => {
    expect(
      availabilityBadgeView(availability({ probeCount: 0, successCount: 0, uptimeRatio: 0 })),
    ).toEqual({
      label: "Sin probes",
      tone: "neutral",
    });
  });

  test("danger and explicit count when any challenge mismatch exists", () => {
    expect(
      availabilityBadgeView(
        availability({
          uptimeRatio: 0.9,
          challengeMismatchCount: 2,
          lastStatus: "destination_mismatch",
        }),
      ),
    ).toEqual({ label: "Challenge mismatch (2)", tone: "danger" });
  });

  test("ok / warn / danger tones by uptime percentage", () => {
    expect(availabilityBadgeView(availability({ uptimeRatio: 0.99 })).tone).toBe("ok");
    expect(availabilityBadgeView(availability({ uptimeRatio: 0.85 })).tone).toBe("warn");
    expect(availabilityBadgeView(availability({ uptimeRatio: 0.5 })).tone).toBe("danger");
  });
});
