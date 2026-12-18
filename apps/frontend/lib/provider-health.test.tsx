import { describe, expect, mock, test } from "bun:test";
import type { StellarProvider, StellarProviderHealthResponse } from "contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { healthBadgeForProvider } from "./provider-health";

mock.module("next/link", () => ({
  default: ({
    children,
    href,
    prefetch: _prefetch,
    ...props
  }: React.ComponentProps<"a"> & { href: string; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

const provider: StellarProvider = {
  id: "contract/1",
  contractId: "contract",
  providerId: 1,
  name: "Rates Provider",
  endpoint: "https://provider.test/api/rate",
  priceUsdc: 0.005,
  ownerAccount: "GOWNER",
  paymentAsset: "USDC",
  category: "data",
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: null,
};

const registryHealth = (
  overrides: Partial<StellarProviderHealthResponse> = {},
): StellarProviderHealthResponse => ({
  generatedAt: "2026-12-18T10:00:00.000Z",
  source: "registry",
  probe: { enabled: true, intervalSec: 60 },
  providers: [
    {
      providerId: "contract/1",
      lastSuccessfulPaymentAt: "2026-12-18T09:00:00.000Z",
      probe: {
        status: "ok",
        checkedAt: "2026-12-18T09:59:00.000Z",
        latencyMs: 42,
        httpStatus: 402,
      },
    },
  ],
  ...overrides,
});

describe("provider health badge", () => {
  test("maps registry probe status to a badge with payment/probe context", () => {
    const badge = healthBadgeForProvider(registryHealth(), "contract/1");
    expect(badge).toEqual({
      label: "Operativo",
      tone: "ok",
      title:
        "Probe 2026-12-18T09:59:00.000Z (HTTP 402) · 42ms · Último pago exitoso: 2026-12-18T09:00:00.000Z",
    });
    expect(
      healthBadgeForProvider(
        registryHealth({
          providers: [
            {
              providerId: "contract/1",
              lastSuccessfulPaymentAt: null,
              probe: {
                status: "degraded",
                checkedAt: "2026-12-18T09:59:00.000Z",
                latencyMs: null,
                httpStatus: 500,
              },
            },
          ],
        }),
        "contract/1",
      )?.label,
    ).toBe("Degradado");
  });

  test("never invents health data for fixture sources or missing registry rows", () => {
    const fixture = registryHealth({
      source: "fixture",
      providers: [
        {
          providerId: "contract/1",
          lastSuccessfulPaymentAt: null,
          probe: {
            status: "ok",
            checkedAt: "2026-12-18T09:59:00.000Z",
            latencyMs: 1,
            httpStatus: 402,
          },
        },
      ],
    });
    expect(healthBadgeForProvider(fixture, "contract/1")).toBeNull();
    expect(healthBadgeForProvider(registryHealth(), "contract/unknown")).toBeNull();
    expect(healthBadgeForProvider(null, "contract/1")).toBeNull();
  });

  test("renders the badge on provider cards only when a registry badge exists", async () => {
    const { ProviderCard } = await import("../components/stellar/ProviderCard");

    const withBadge = renderToStaticMarkup(
      <ProviderCard
        provider={provider}
        healthBadge={healthBadgeForProvider(registryHealth(), "contract/1")}
      />,
    );
    expect(withBadge).toContain("Operativo");
    expect(withBadge).toContain("Último pago exitoso");

    const withoutBadge = renderToStaticMarkup(
      <ProviderCard
        provider={provider}
        healthBadge={healthBadgeForProvider(
          registryHealth({ source: "fixture", providers: [] }),
          "contract/1",
        )}
      />,
    );
    expect(withoutBadge).not.toContain("Operativo");
    expect(withoutBadge).not.toContain("Degradado");
    expect(withoutBadge).not.toContain("Sin datos");
  });
});
