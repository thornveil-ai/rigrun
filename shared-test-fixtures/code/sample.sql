-- Create the wells and readings schema with proper constraints

CREATE TABLE wells (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        VARCHAR(255) NOT NULL UNIQUE,
    latitude    DECIMAL(9, 6),
    longitude   DECIMAL(9, 6),
    status      VARCHAR(20) NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'inactive', 'abandoned')),
    target_depth_ft NUMERIC(10, 2),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE readings (
    id          BIGSERIAL PRIMARY KEY,
    well_id     UUID NOT NULL REFERENCES wells(id) ON DELETE CASCADE,
    depth_ft    NUMERIC(10, 2) NOT NULL,
    pressure_psi NUMERIC(10, 2) NOT NULL,
    temperature_f NUMERIC(8, 2),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_readings_well_time ON readings (well_id, recorded_at DESC);

-- CTE: Recent abnormal pressure readings per well
WITH recent_readings AS (
    SELECT
        r.well_id,
        r.depth_ft,
        r.pressure_psi,
        r.temperature_f,
        r.recorded_at,
        r.pressure_psi / NULLIF(r.depth_ft, 0) AS gradient
    FROM readings r
    WHERE r.recorded_at >= NOW() - INTERVAL '24 hours'
),
abnormal AS (
    SELECT *
    FROM recent_readings
    WHERE ABS(gradient - 0.465) > 0.05
)
SELECT
    w.name AS well_name,
    COUNT(a.*) AS abnormal_count,
    AVG(a.pressure_psi) AS avg_pressure,
    MAX(a.pressure_psi) AS max_pressure,
    MIN(a.recorded_at) AS first_abnormal,
    MAX(a.recorded_at) AS last_abnormal
FROM wells w
JOIN abnormal a ON w.id = a.well_id
GROUP BY w.id, w.name
HAVING COUNT(a.*) > 5
ORDER BY abnormal_count DESC;

-- Window function: Rank wells by recent max pressure
SELECT
    w.name,
    r.pressure_psi,
    r.recorded_at,
    RANK() OVER (PARTITION BY w.id ORDER BY r.pressure_psi DESC) AS pressure_rank,
    LAG(r.pressure_psi) OVER (PARTITION BY w.id ORDER BY r.recorded_at) AS prev_pressure,
    r.pressure_psi - LAG(r.pressure_psi) OVER (PARTITION BY w.id ORDER BY r.recorded_at) AS pressure_delta
FROM wells w
JOIN readings r ON w.id = r.well_id
WHERE r.recorded_at >= NOW() - INTERVAL '1 hour';
