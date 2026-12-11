ALTER TABLE public.hardware_devices
  ADD COLUMN IF NOT EXISTS battery_level integer,
  ADD COLUMN IF NOT EXISTS battery_voltage numeric(5, 2),
  ADD COLUMN IF NOT EXISTS battery_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS low_battery_alert_sent_at timestamptz;
