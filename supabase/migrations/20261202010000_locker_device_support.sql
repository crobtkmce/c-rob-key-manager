-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: locker-device Edge Function Support (CROB_LOCKER_01)
-- ====================================================================

-- 1. Add telemetry columns for heartbeat (ip_address, wifi_status, device_state)
ALTER TABLE public.hardware_devices
  ADD COLUMN IF NOT EXISTS ip_address TEXT,
  ADD COLUMN IF NOT EXISTS wifi_status TEXT,
  ADD COLUMN IF NOT EXISTS device_state TEXT;

-- 2. Seed CROB_LOCKER_01 (preserving existing MAIN_DOOR_1 and any other rows)
INSERT INTO public.hardware_devices (device_id, name, is_active)
VALUES ('CROB_LOCKER_01', 'C-ROB Smart Key Locker 01', true)
ON CONFLICT (device_id) DO NOTHING;

-- 3. Grant column-level SELECT on the new non-sensitive status columns to authenticated admins
GRANT SELECT (
  ip_address,
  wifi_status,
  device_state
) ON public.hardware_devices TO authenticated;
