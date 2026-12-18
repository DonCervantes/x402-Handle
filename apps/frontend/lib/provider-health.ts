import type { StellarProviderHealthResponse } from "contracts";

export type ProviderHealthBadgeTone = "ok" | "degraded" | "unknown";

export type ProviderHealthBadge = {
  label: string;
  tone: ProviderHealthBadgeTone;
  title: string;
};

const LABELS: Record<ProviderHealthBadgeTone, string> = {
  ok: "Operativo",
  degraded: "Degradado",
  unknown: "Sin datos",
};

/**
 * Derives a provider card health badge from the BFF response.
 * Returns null when the source is fixture or the provider has no entry, so the
 * UI never fabricates health data.
 */
export function healthBadgeForProvider(
  health: StellarProviderHealthResponse | null | undefined,
  providerId: string,
): ProviderHealthBadge | null {
  if (!health || health.source !== "registry") return null;
  const entry = health.providers.find((provider) => provider.providerId === providerId);
  if (!entry) return null;

  const { probe, lastSuccessfulPaymentAt } = entry;
  const tone: ProviderHealthBadgeTone =
    probe.status === "ok" ? "ok" : probe.status === "degraded" ? "degraded" : "unknown";

  const titleParts: string[] = [];
  if (probe.checkedAt) {
    const latency = probe.latencyMs !== null ? ` · ${probe.latencyMs}ms` : "";
    const http = probe.httpStatus !== null ? ` (HTTP ${probe.httpStatus})` : "";
    titleParts.push(`Probe ${probe.checkedAt}${http}${latency}`);
  } else {
    titleParts.push("Sin probe reciente");
  }
  titleParts.push(
    lastSuccessfulPaymentAt
      ? `Último pago exitoso: ${lastSuccessfulPaymentAt}`
      : "Sin pagos exitosos registrados",
  );

  return {
    label: LABELS[tone],
    tone,
    title: titleParts.join(" · "),
  };
}
