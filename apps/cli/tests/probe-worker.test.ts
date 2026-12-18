import { describe, expect, test } from "bun:test";
import { runProbePass, type ProbeWorkerRecord } from "../scripts/probes/runner";

describe("runProbePass", () => {
  test("probes each provider and persists ok/mismatch records", async () => {
    const saved: ProbeWorkerRecord[] = [];
    const now = new Date("2026-06-30T12:00:00.000Z");
    const summary = await runProbePass({
      listProviders: async () => [
        {
          id: "C1/1",
          endpoint: "https://good.example.com/rate",
          priceUsdc: 0.005,
          ownerAccount: "GOWNER",
          paymentAsset: "USDC",
        },
        {
          id: "C1/2",
          endpoint: "https://bad.example.com/rate",
          priceUsdc: 0.01,
          ownerAccount: "GOWNER2",
          paymentAsset: "USDC",
        },
      ],
      probe: async (provider) =>
        provider.id === "C1/1"
          ? {
              status: "ok",
              ok: true,
              mismatch: false,
              latencyMs: 45,
              httpStatus: 402,
              detail: null,
            }
          : {
              status: "destination_mismatch",
              ok: false,
              mismatch: true,
              latencyMs: 60,
              httpStatus: 402,
              detail: "wrong destination",
            },
      saveProbe: async (record) => {
        saved.push(record);
      },
      now: () => now,
      concurrency: 1,
    });

    expect(summary).toEqual({ providers: 2, probed: 2, ok: 1, mismatches: 1, errors: 1 });
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({
      providerId: "C1/1",
      probedAt: now,
      status: "ok",
      ok: true,
      mismatch: false,
    });
    expect(saved[1]).toMatchObject({
      providerId: "C1/2",
      status: "destination_mismatch",
      mismatch: true,
    });
  });

  test("isolates probe and save failures so remaining providers still run", async () => {
    const saved: ProbeWorkerRecord[] = [];
    const errors: unknown[] = [];
    const summary = await runProbePass({
      listProviders: async () => [
        {
          id: "throws",
          endpoint: "https://a.example.com",
          priceUsdc: 1,
          ownerAccount: "G1",
          paymentAsset: "USDC",
        },
        {
          id: "saves-fail",
          endpoint: "https://b.example.com",
          priceUsdc: 1,
          ownerAccount: "G2",
          paymentAsset: "USDC",
        },
        {
          id: "ok",
          endpoint: "https://c.example.com",
          priceUsdc: 1,
          ownerAccount: "G3",
          paymentAsset: "USDC",
        },
      ],
      probe: async (provider) => {
        if (provider.id === "throws") throw new Error("boom");
        return {
          status: "ok",
          ok: true,
          mismatch: false,
          latencyMs: 10,
          httpStatus: 402,
          detail: null,
        };
      },
      saveProbe: async (record) => {
        if (record.providerId === "saves-fail") throw new Error("db down");
        saved.push(record);
      },
      now: () => new Date("2026-06-30T12:00:00.000Z"),
      concurrency: 2,
      onError: (_provider, error) => errors.push(error),
    });

    // The thrown probe becomes a network_error record and is still persisted;
    // only the save failure increments the worker error callback.
    expect(summary.providers).toBe(3);
    expect(summary.probed).toBe(2);
    expect(summary.ok).toBe(1);
    expect(summary.errors).toBe(2);
    expect(errors).toHaveLength(1);
    expect(saved.find((r) => r.providerId === "throws")?.status).toBe("network_error");
    expect(saved.find((r) => r.providerId === "ok")?.ok).toBe(true);
  });
});
