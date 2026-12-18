-- Issue #205: availability probes for Stellar providers.
-- The probe worker (apps/cli/scripts/probe-worker.ts) appends one row per
-- unauthenticated 402 challenge check. The BFF aggregates the last
-- PROBE_WINDOW_HOURS (default 24h) to compute uptime, latency percentiles and
-- challenge-mismatch counts for the Trust Score and provider intelligence.

CREATE TABLE IF NOT EXISTS provider_probes (
  id              bigserial PRIMARY KEY,
  provider_id     text NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  probed_at       timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL,
  ok              boolean NOT NULL DEFAULT false,
  mismatch        boolean NOT NULL DEFAULT false,
  latency_ms      integer,
  http_status     integer,
  detail          text
);

CREATE INDEX IF NOT EXISTS provider_probes_provider_probed_idx
  ON provider_probes(provider_id, probed_at DESC);
