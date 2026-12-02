-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Restore column-level SELECT on public.hardware_devices
--            for authenticated admins (excluding api_key_hash)
-- ====================================================================

-- 1. Ensure RLS remains enabled and service_role retains full access
ALTER TABLE public.hardware_devices ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.hardware_devices TO service_role;

-- 2. Restore column-level SELECT for authenticated (never granting api_key_hash)
GRANT SELECT (
  device_id,
  name,
  is_active,
  is_online,
  current_operation,
  last_seen_at,
  last_heartbeat_at,
  last_sync_at,
  firmware_version,
  ip_address,
  wifi_status,
  device_state,
  created_at
) ON public.hardware_devices TO authenticated;

-- 3. Ensure admin-only SELECT RLS policy exists without duplicating
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'hardware_devices'
      AND policyname = 'Admins can view hardware devices'
  ) THEN
    CREATE POLICY "Admins can view hardware devices"
    ON public.hardware_devices
    FOR SELECT
    TO authenticated
    USING (
      EXISTS (
        SELECT 1 FROM public.profiles
        WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
      )
    );
  END IF;
END $$;

-- 4. Ensure public.hardware_devices belongs to supabase_realtime publication
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'hardware_devices'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.hardware_devices;
  END IF;
END $$;
