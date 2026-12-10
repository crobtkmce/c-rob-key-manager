-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Real-Time Battery Monitoring & Low Battery Alert History
-- ====================================================================

-- 1. Extend public.hardware_devices with battery telemetry & alert hysteresis state
ALTER TABLE public.hardware_devices
  ADD COLUMN IF NOT EXISTS battery_percentage NUMERIC(5, 2),
  ADD COLUMN IF NOT EXISTS battery_voltage NUMERIC(6, 3),
  ADD COLUMN IF NOT EXISTS battery_status TEXT,
  ADD COLUMN IF NOT EXISTS battery_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS low_battery_alert_active BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_low_battery_alert_at TIMESTAMPTZ;

ALTER TABLE public.hardware_devices
  DROP CONSTRAINT IF EXISTS chk_hardware_battery_percentage;

ALTER TABLE public.hardware_devices
  ADD CONSTRAINT chk_hardware_battery_percentage CHECK (
    battery_percentage IS NULL OR (battery_percentage >= 0 AND battery_percentage <= 100)
  );

ALTER TABLE public.hardware_devices
  DROP CONSTRAINT IF EXISTS chk_hardware_battery_voltage;

ALTER TABLE public.hardware_devices
  ADD CONSTRAINT chk_hardware_battery_voltage CHECK (
    battery_voltage IS NULL OR (battery_voltage >= 0 AND battery_voltage <= 60)
  );

ALTER TABLE public.hardware_devices
  DROP CONSTRAINT IF EXISTS chk_hardware_battery_status;

ALTER TABLE public.hardware_devices
  ADD CONSTRAINT chk_hardware_battery_status CHECK (
    battery_status IS NULL OR battery_status IN ('Healthy', 'Good', 'Low', 'Critical', 'Unavailable')
  );

-- Grant column-level SELECT on the new battery columns to authenticated
-- (still restricted to admins by the existing RLS policy "Admins can view hardware devices")
GRANT SELECT (
  battery_percentage,
  battery_voltage,
  battery_status,
  battery_updated_at,
  low_battery_alert_active,
  last_low_battery_alert_at
) ON public.hardware_devices TO authenticated;

-- 2. Battery Alert History Table (prevents duplicate alerts across restarts)
CREATE TABLE IF NOT EXISTS public.battery_alert_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL REFERENCES public.hardware_devices(device_id) ON DELETE CASCADE,
  battery_percentage NUMERIC(5, 2) NOT NULL,
  battery_voltage NUMERIC(6, 3),
  alert_type TEXT NOT NULL DEFAULT 'LOW_BATTERY_CRITICAL'
    CHECK (alert_type IN ('LOW_BATTERY_CRITICAL', 'BATTERY_RECOVERED')),
  recipient_emails TEXT[] NOT NULL DEFAULT '{}',
  email_sent BOOLEAN NOT NULL DEFAULT false,
  error_message TEXT,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_battery_alert_history_device_detected
  ON public.battery_alert_history (device_id, detected_at DESC);

ALTER TABLE public.battery_alert_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.battery_alert_history FROM anon;
GRANT SELECT ON public.battery_alert_history TO authenticated;
GRANT ALL ON public.battery_alert_history TO service_role;

DROP POLICY IF EXISTS "Admins can view battery alert history" ON public.battery_alert_history;
CREATE POLICY "Admins can view battery alert history"
  ON public.battery_alert_history
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Enable Supabase Realtime on battery_alert_history (hardware_devices is already published)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'battery_alert_history'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.battery_alert_history;
  END IF;
END $$;
