"use client";

import { useProviders } from "@/app/providers";

export function DemoModeBanner({ fixtureMode = false }: { fixtureMode?: boolean }) {
  const { hydrated, demoOpted, optOutDemo } = useProviders();
  const showDemoOpted = hydrated && demoOpted;
  if (!fixtureMode && !showDemoOpted) return null;

  const handleReset = () => {
    if (window.confirm("Reset demo data? Your own providers will be kept.")) {
      optOutDemo();
    }
  };

  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "10px 14px",
        marginTop: 24,
        marginBottom: 12,
        borderRadius: 8,
        background: "rgba(44, 122, 123, 0.06)",
        border: "1px solid rgba(44, 122, 123, 0.18)",
        fontSize: 13,
        color: "var(--text-2)",
      }}
    >
      <span>{fixtureMode ? "Showing demo data (fixtures)" : "Showing demo data"}</span>
      {showDemoOpted ? (
        <button
          type="button"
          onClick={handleReset}
          style={{
            background: "transparent",
            border: "none",
            color: "var(--teal)",
            fontSize: 13,
            fontWeight: 500,
            cursor: "pointer",
            padding: 0,
          }}
        >
          Reset demo
        </button>
      ) : null}
    </div>
  );
}
