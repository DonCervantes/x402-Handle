import type { ProviderAvailability } from "contracts";

export type AvailabilityBadgeTone = "ok" | "warn" | "danger" | "neutral";

export type AvailabilityBadgeView = {
  label: string;
  tone: AvailabilityBadgeTone;
};

const TONE_COLOR: Record<AvailabilityBadgeTone, string> = {
  ok: "var(--signal-priority)",
  warn: "var(--signal-attention)",
  danger: "var(--danger)",
  neutral: "var(--text-3)",
};

export function availabilityBadgeView(availability: ProviderAvailability): AvailabilityBadgeView {
  if (availability.probeCount === 0) {
    return { label: "Sin probes", tone: "neutral" };
  }
  if (availability.challengeMismatchCount > 0) {
    return {
      label: `Challenge mismatch (${availability.challengeMismatchCount})`,
      tone: "danger",
    };
  }
  const uptimePct = Math.round(availability.uptimeRatio * 100);
  if (uptimePct >= 95) return { label: `Disponible ${uptimePct}%`, tone: "ok" };
  if (uptimePct >= 80) return { label: `Disponible ${uptimePct}%`, tone: "warn" };
  return { label: `Disponibilidad ${uptimePct}%`, tone: "danger" };
}

export function AvailabilityBadge({ availability }: { availability: ProviderAvailability }) {
  const view = availabilityBadgeView(availability);
  return (
    <span
      data-availability-tone={view.tone}
      style={{
        fontSize: 11,
        fontWeight: 600,
        color: TONE_COLOR[view.tone],
        whiteSpace: "nowrap",
      }}
    >
      {view.label}
    </span>
  );
}
