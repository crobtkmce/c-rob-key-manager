-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Extend public.key_sessions for Live Key Session Monitoring
-- ====================================================================

-- 1. Make booking_id and current_holder nullable so fingerprint-based
--    sessions (which may not have a booking or linked profile) are supported.
ALTER TABLE public.key_sessions
  ALTER COLUMN booking_id DROP NOT NULL,
  ALTER COLUMN current_holder DROP NOT NULL;

-- 2. Add device, holder metadata, authentication method, and created_at columns
ALTER TABLE public.key_sessions
  ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT 'CROB_LOCKER_01'
    REFERENCES public.hardware_devices(device_id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS fingerprint_id INTEGER,
  ADD COLUMN IF NOT EXISTS holder_name TEXT,
  ADD COLUMN IF NOT EXISTS roll_number TEXT,
  ADD COLUMN IF NOT EXISTS role TEXT,
  ADD COLUMN IF NOT EXISTS authentication_method TEXT NOT NULL DEFAULT 'fingerprint',
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 3. Prevent multiple simultaneous active sessions for the same locker device
CREATE UNIQUE INDEX IF NOT EXISTS idx_key_sessions_one_active_per_device
  ON public.key_sessions (device_id)
  WHERE (status = 'active');

-- 4. Index for fast active + recent completed session lookups
CREATE INDEX IF NOT EXISTS idx_key_sessions_device_status_started
  ON public.key_sessions (device_id, status, started_at DESC);

-- 5. Ensure admins can read all key sessions
DROP POLICY IF EXISTS "Admins can view all key sessions" ON public.key_sessions;
CREATE POLICY "Admins can view all key sessions"
  ON public.key_sessions
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- 6. Enable Supabase Realtime on public.key_sessions
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.key_sessions;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
