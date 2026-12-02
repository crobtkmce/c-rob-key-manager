-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Fingerprint Management, Device Commands & Device Status
-- ====================================================================

-- 1. Ensure public.hardware_devices exists (matching 20260928000000_otp_security_remediation.sql)
--    and extend it with live status tracking columns.
CREATE TABLE IF NOT EXISTS public.hardware_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  api_key_hash TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.hardware_devices ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.hardware_devices TO service_role;
REVOKE ALL ON public.hardware_devices FROM authenticated, anon;

ALTER TABLE public.hardware_devices
  ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS current_operation TEXT NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS firmware_version TEXT;

-- Ensure MAIN_DOOR_1 exists
INSERT INTO public.hardware_devices (device_id, name, is_active)
VALUES ('MAIN_DOOR_1', 'C-ROB Lab Main Door Key Locker', true)
ON CONFLICT (device_id) DO NOTHING;

-- Allow authenticated admins to read non-sensitive device status columns
-- (api_key_hash remains completely hidden from authenticated/anon)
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
  created_at
) ON public.hardware_devices TO authenticated;

DROP POLICY IF EXISTS "Admins can view hardware devices" ON public.hardware_devices;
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

-- 2. Create public.fingerprints table
CREATE TABLE IF NOT EXISTS public.fingerprints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint_id INTEGER NOT NULL CHECK (fingerprint_id > 0),
  device_id TEXT NOT NULL DEFAULT 'MAIN_DOOR_1' REFERENCES public.hardware_devices(device_id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT 'Unnamed Fingerprint',
  status TEXT NOT NULL DEFAULT 'execom' CHECK (status IN ('execom', 'admin', 'revoked', 'inactive')),
  enrollment_status TEXT NOT NULL DEFAULT 'completed' CHECK (enrollment_status IN ('pending', 'completed', 'failed', 'deleting')),
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fingerprints_device_fp_id_unique UNIQUE (device_id, fingerprint_id)
);

CREATE INDEX IF NOT EXISTS idx_fingerprints_device_id ON public.fingerprints(device_id);
CREATE INDEX IF NOT EXISTS idx_fingerprints_status ON public.fingerprints(status);
CREATE INDEX IF NOT EXISTS idx_fingerprints_created_at ON public.fingerprints(created_at DESC);

ALTER TABLE public.fingerprints ENABLE ROW LEVEL SECURITY;

GRANT ALL ON public.fingerprints TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fingerprints TO authenticated;

DROP POLICY IF EXISTS "Admins can manage fingerprints" ON public.fingerprints;
CREATE POLICY "Admins can manage fingerprints"
ON public.fingerprints
FOR ALL
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.profiles
    WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.profiles
    WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
  )
);

-- Trigger to auto-update updated_at on fingerprints
CREATE OR REPLACE FUNCTION public.set_fingerprints_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_fingerprints_updated_at ON public.fingerprints;
CREATE TRIGGER tr_fingerprints_updated_at
BEFORE UPDATE ON public.fingerprints
FOR EACH ROW
EXECUTE FUNCTION public.set_fingerprints_updated_at();

-- 3. Create public.device_commands table
CREATE TABLE IF NOT EXISTS public.device_commands (
  command_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL DEFAULT 'MAIN_DOOR_1' REFERENCES public.hardware_devices(device_id) ON DELETE CASCADE,
  command_type TEXT NOT NULL CHECK (command_type IN ('ENROLL_FINGERPRINT', 'DELETE_FINGERPRINT', 'SYNC_FINGERPRINTS')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  result JSONB,
  error_message TEXT,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_device_commands_device_status_created
  ON public.device_commands(device_id, status, created_at ASC);

ALTER TABLE public.device_commands ENABLE ROW LEVEL SECURITY;

GRANT ALL ON public.device_commands TO service_role;
GRANT SELECT ON public.device_commands TO authenticated;

DROP POLICY IF EXISTS "Admins can view device commands" ON public.device_commands;
CREATE POLICY "Admins can view device commands"
ON public.device_commands
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.profiles
    WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
  )
);

-- 4. Enable Supabase Realtime for live admin dashboard updates
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.fingerprints;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.device_commands;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.hardware_devices;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
