-- Migration 009: performance indexes for filtered queries

create index if not exists readings_meter_id_timestamp_idx
  on readings(meter_id, timestamp);

create index if not exists certificates_status_created_at_idx
  on certificates(status, created_at);

create index if not exists audit_anchors_tx_hash_idx
  on audit_anchors(tx_hash);

-- Indexes required for the cooperative-scoped readings query
-- (GET /api/v1/readings filters readings by meter_id and meters by cooperative_id).
-- These are also created in 20240101000002_indexes.sql; the guards below keep
-- fresh environments idempotent and make the requirement explicit.
create index if not exists readings_meter_id_idx
  on readings(meter_id);

create index if not exists meters_cooperative_id_idx
  on meters(cooperative_id);