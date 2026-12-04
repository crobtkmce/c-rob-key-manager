-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Key Handover OTP Verification & Immutable Audit History
-- ====================================================================

-- 1. Extend public.handovers (acting as key_handover_requests)
ALTER TABLE public.handovers
  ADD COLUMN IF NOT EXISTS from_email TEXT,
  ADD COLUMN IF NOT EXISTS to_email TEXT,
  ADD COLUMN IF NOT EXISTS otp_hash TEXT,
  ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts INT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

ALTER TABLE public.handovers
  DROP CONSTRAINT IF EXISTS valid_status;

ALTER TABLE public.handovers
  ADD CONSTRAINT valid_status CHECK (
    status IN (
      'PENDING',
      'COMPLETED',
      'EXPIRED',
      'CANCELLED',
      'REJECTED',
      'pending_acceptance',
      'completed',
      'rejected',
      'cancelled',
      'expired'
    )
  );

ALTER TABLE public.handovers
  ALTER COLUMN status SET DEFAULT 'PENDING';

-- Prevent multiple simultaneous pending handover requests for the same session
CREATE UNIQUE INDEX IF NOT EXISTS idx_handovers_one_pending_per_session
  ON public.handovers (session_id)
  WHERE (status IN ('PENDING', 'pending_acceptance'));

CREATE INDEX IF NOT EXISTS idx_handovers_status ON public.handovers (status);
CREATE INDEX IF NOT EXISTS idx_handovers_created_at ON public.handovers (created_at DESC);

-- Column-level SELECT protection: never expose otp_hash to frontend clients
REVOKE ALL ON public.handovers FROM anon;
REVOKE SELECT ON public.handovers FROM authenticated;
GRANT SELECT (
  id,
  session_id,
  from_user_id,
  to_user_id,
  from_email,
  to_email,
  status,
  expires_at,
  attempts,
  max_attempts,
  last_attempt_at,
  locked_until,
  completed_at,
  created_at,
  updated_at
) ON public.handovers TO authenticated;
GRANT ALL ON public.handovers TO service_role;

-- Update RLS policies on public.handovers so involved users and staff (admin/execom) can read
DROP POLICY IF EXISTS "Users can view handovers involving them" ON public.handovers;
CREATE POLICY "Users can view handovers involving them" ON public.handovers
  FOR SELECT TO authenticated
  USING (
    auth.uid() = from_user_id
    OR auth.uid() = to_user_id
    OR public.is_staff(auth.uid())
  );

-- Ensure staff can read key_sessions for admin handover history monitoring
DROP POLICY IF EXISTS "Staff can read all key sessions" ON public.key_sessions;
CREATE POLICY "Staff can read all key sessions" ON public.key_sessions
  FOR SELECT TO authenticated
  USING (public.is_staff(auth.uid()));

-- 2. Immutable Audit History Table: public.key_handover_history
CREATE TABLE IF NOT EXISTS public.key_handover_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES public.key_sessions(id) ON DELETE CASCADE,
  previous_holder_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  new_holder_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  previous_holder_email TEXT NOT NULL,
  new_holder_email TEXT NOT NULL,
  handover_request_id UUID NOT NULL UNIQUE REFERENCES public.handovers(id) ON DELETE CASCADE,
  handover_timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_key_handover_history_session_id
  ON public.key_handover_history (session_id);
CREATE INDEX IF NOT EXISTS idx_key_handover_history_previous_holder
  ON public.key_handover_history (previous_holder_id);
CREATE INDEX IF NOT EXISTS idx_key_handover_history_new_holder
  ON public.key_handover_history (new_holder_id);
CREATE INDEX IF NOT EXISTS idx_key_handover_history_timestamp
  ON public.key_handover_history (handover_timestamp DESC);

ALTER TABLE public.key_handover_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.key_handover_history FROM anon;
GRANT SELECT ON public.key_handover_history TO authenticated;
GRANT ALL ON public.key_handover_history TO service_role;

DROP POLICY IF EXISTS "Users and staff can view handover history" ON public.key_handover_history;
CREATE POLICY "Users and staff can view handover history" ON public.key_handover_history
  FOR SELECT TO authenticated
  USING (
    auth.uid() = previous_holder_id
    OR auth.uid() = new_holder_id
    OR public.is_staff(auth.uid())
  );

-- Explicitly deny client mutations on immutable audit history
DROP POLICY IF EXISTS "No client inserts on handover history" ON public.key_handover_history;
CREATE POLICY "No client inserts on handover history" ON public.key_handover_history
  FOR INSERT TO authenticated
  WITH CHECK (false);

DROP POLICY IF EXISTS "No client updates on handover history" ON public.key_handover_history;
CREATE POLICY "No client updates on handover history" ON public.key_handover_history
  FOR UPDATE TO authenticated
  USING (false);

DROP POLICY IF EXISTS "No client deletes on handover history" ON public.key_handover_history;
CREATE POLICY "No client deletes on handover history" ON public.key_handover_history
  FOR DELETE TO authenticated
  USING (false);

-- 3. Atomic OTP Verification & Ownership Transfer RPC
CREATE OR REPLACE FUNCTION public.verify_and_complete_handover(
  p_handover_id UUID,
  p_user_id UUID,
  p_user_email TEXT,
  p_otp_hash TEXT,
  p_legacy_hash TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_handover RECORD;
  v_session RECORD;
  v_holder_role TEXT;
  v_end_time TIMESTAMPTZ;
  v_new_attempts INT;
  v_from_email TEXT;
  v_to_email TEXT;
BEGIN
  -- 1. Lock the handover row
  SELECT * INTO v_handover
  FROM public.handovers
  WHERE id = p_handover_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Handover request not found.');
  END IF;

  -- 2. Verify intended recipient
  IF v_handover.to_user_id != p_user_id OR (
    v_handover.to_email IS NOT NULL AND lower(v_handover.to_email) != lower(trim(p_user_email))
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'You are not the intended recipient of this handover request.');
  END IF;

  -- 3. Verify request is still pending
  IF v_handover.status NOT IN ('PENDING', 'pending_acceptance') THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_PENDING', 'error', 'This handover request is no longer pending.');
  END IF;

  -- 4. Verify OTP has not expired
  IF now() > v_handover.expires_at THEN
    UPDATE public.handovers
    SET status = 'EXPIRED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'This handover OTP has expired. Please ask the current key holder to initiate a new handover.');
  END IF;

  -- 5. Rate limiting / attempt check
  IF v_handover.locked_until IS NOT NULL AND now() < v_handover.locked_until THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCKED', 'error', 'Too many failed OTP attempts. Please request a new handover.');
  END IF;

  IF v_handover.attempts >= v_handover.max_attempts THEN
    UPDATE public.handovers
    SET status = 'EXPIRED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'MAX_ATTEMPTS', 'error', 'Maximum OTP verification attempts exceeded. This handover request has been invalidated.');
  END IF;

  -- 6. Verify OTP hash
  IF v_handover.otp_hash IS NULL OR (
    v_handover.otp_hash != p_otp_hash
    AND (p_legacy_hash IS NULL OR v_handover.otp_hash != p_legacy_hash)
  ) THEN
    v_new_attempts := v_handover.attempts + 1;

    IF v_new_attempts >= v_handover.max_attempts THEN
      UPDATE public.handovers
      SET
        attempts = v_new_attempts,
        last_attempt_at = now(),
        locked_until = now() + interval '15 minutes',
        status = 'EXPIRED',
        updated_at = now()
      WHERE id = p_handover_id;

      RETURN jsonb_build_object(
        'success', false,
        'code', 'MAX_ATTEMPTS',
        'error', 'Invalid OTP. Maximum attempts exceeded; this handover request has been invalidated.',
        'attempts_remaining', 0
      );
    ELSE
      UPDATE public.handovers
      SET
        attempts = v_new_attempts,
        last_attempt_at = now(),
        updated_at = now()
      WHERE id = p_handover_id;

      RETURN jsonb_build_object(
        'success', false,
        'code', 'INVALID_OTP',
        'error', 'Invalid OTP. ' || (v_handover.max_attempts - v_new_attempts) || ' attempt(s) remaining.',
        'attempts_remaining', (v_handover.max_attempts - v_new_attempts)
      );
    END IF;
  END IF;

  -- 7. Lock the active session row
  SELECT ks.id, ks.current_holder, ks.booking_id, ks.status, b.start_time, b.duration_hours
  INTO v_session
  FROM public.key_sessions ks
  JOIN public.bookings b ON b.id = ks.booking_id
  WHERE ks.id = v_handover.session_id
  FOR UPDATE;

  IF NOT FOUND OR v_session.status != 'active' THEN
    UPDATE public.handovers
    SET status = 'EXPIRED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'SESSION_INACTIVE', 'error', 'The key-holding session is no longer active.');
  END IF;

  IF v_session.current_holder != v_handover.from_user_id THEN
    UPDATE public.handovers
    SET status = 'EXPIRED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'HOLDER_CHANGED', 'error', 'The sender is no longer the current key holder.');
  END IF;

  -- Check booking end time only if the current holder is an ordinary user (not execom/admin)
  SELECT role INTO v_holder_role FROM public.profiles WHERE id = v_session.current_holder;
  IF COALESCE(v_holder_role, 'member') NOT IN ('execom', 'admin') THEN
    v_end_time := v_session.start_time + (v_session.duration_hours || ' hours')::INTERVAL;
    IF now() >= v_end_time THEN
      UPDATE public.handovers
      SET status = 'EXPIRED', updated_at = now()
      WHERE id = p_handover_id;

      RETURN jsonb_build_object('success', false, 'code', 'SESSION_ENDED', 'error', 'The authorized booking period has ended.');
    END IF;
  END IF;

  -- 8. Resolve emails for audit history
  SELECT COALESCE(v_handover.from_email, email) INTO v_from_email
  FROM public.profiles WHERE id = v_handover.from_user_id;

  SELECT COALESCE(v_handover.to_email, email) INTO v_to_email
  FROM public.profiles WHERE id = p_user_id;

  -- 9. Execute atomic ownership transfer & immutable audit record
  UPDATE public.key_sessions
  SET current_holder = p_user_id
  WHERE id = v_session.id;

  UPDATE public.handovers
  SET
    status = 'COMPLETED',
    completed_at = now(),
    updated_at = now(),
    from_email = COALESCE(from_email, v_from_email),
    to_email = COALESCE(to_email, v_to_email)
  WHERE id = p_handover_id;

  INSERT INTO public.key_handover_history (
    session_id,
    previous_holder_id,
    new_holder_id,
    previous_holder_email,
    new_holder_email,
    handover_request_id,
    handover_timestamp
  ) VALUES (
    v_session.id,
    v_handover.from_user_id,
    p_user_id,
    COALESCE(v_from_email, ''),
    COALESCE(v_to_email, ''),
    p_handover_id,
    now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'session_id', v_session.id,
    'booking_id', v_session.booking_id,
    'from_user_id', v_handover.from_user_id,
    'to_user_id', p_user_id,
    'from_email', v_from_email,
    'to_email', v_to_email
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_and_complete_handover(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_and_complete_handover(UUID, UUID, TEXT, TEXT, TEXT) TO service_role;
