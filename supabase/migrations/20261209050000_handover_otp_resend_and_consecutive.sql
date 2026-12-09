-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Handover OTP Resend, 5-Min Expiry, Audit & Consecutive Sessions
-- ====================================================================

-- 1. Extend public.handovers with resend tracking & original owner metadata
ALTER TABLE public.handovers
  ADD COLUMN IF NOT EXISTS original_booking_owner_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS otp_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resend_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ DEFAULT now(),
  ADD COLUMN IF NOT EXISTS consecutive_transitioned BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.handovers
  DROP CONSTRAINT IF EXISTS valid_status;

ALTER TABLE public.handovers
  ADD CONSTRAINT valid_status CHECK (
    status IN (
      'PENDING',
      'SUCCESSFUL',
      'COMPLETED',
      'EXPIRED',
      'FAILED',
      'CANCELLED',
      'REJECTED',
      'pending_acceptance',
      'completed',
      'rejected',
      'cancelled',
      'expired'
    )
  );

-- Update column-level SELECT grant on public.handovers to include new non-sensitive columns
REVOKE SELECT ON public.handovers FROM authenticated;
GRANT SELECT (
  id,
  session_id,
  original_booking_owner_id,
  from_user_id,
  to_user_id,
  from_email,
  to_email,
  status,
  expires_at,
  otp_verified_at,
  attempts,
  max_attempts,
  resend_count,
  last_sent_at,
  last_attempt_at,
  locked_until,
  completed_at,
  created_at,
  updated_at
) ON public.handovers TO authenticated;

-- 2. Extend public.key_handover_history with booking owner, window, and metadata
ALTER TABLE public.key_handover_history
  ADD COLUMN IF NOT EXISTS original_booking_owner_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS original_session_start TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS original_session_end TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Enable Supabase Realtime on handovers and key_handover_history
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.handovers;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.key_handover_history;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 3. Update verify_and_complete_handover RPC
--    - Supports verification by either the current sender (in-person modal) or receiver (/handover-verify)
--    - Marks status = 'SUCCESSFUL', sets otp_verified_at, preserves original booking/session window
--    - Updates key_sessions holder metadata atomically
--    - Records full details in key_handover_history and audit_logs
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
  v_from_name TEXT;
  v_to_email TEXT;
  v_to_name TEXT;
  v_to_role TEXT;
  v_to_roll TEXT;
  v_orig_owner_id UUID;
BEGIN
  -- 1. Lock the handover row
  SELECT * INTO v_handover
  FROM public.handovers
  WHERE id = p_handover_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Handover request not found.');
  END IF;

  -- 2. Verify caller is either the sender (modal flow) or the intended receiver (link flow)
  IF p_user_id NOT IN (v_handover.from_user_id, v_handover.to_user_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'You are not authorized to verify this handover request.');
  END IF;

  -- If caller is the receiver, ensure their email also matches to_email
  IF p_user_id = v_handover.to_user_id
     AND v_handover.to_email IS NOT NULL
     AND p_user_email IS NOT NULL
     AND trim(p_user_email) != ''
     AND lower(v_handover.to_email) != lower(trim(p_user_email)) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'Your email does not match the intended recipient.');
  END IF;

  -- 3. Verify request is still pending
  IF v_handover.status NOT IN ('PENDING', 'pending_acceptance') THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_PENDING', 'error', 'This handover request is no longer pending.');
  END IF;

  -- 4. Verify OTP has not expired (5 minutes)
  IF now() > v_handover.expires_at THEN
    UPDATE public.handovers
    SET status = 'EXPIRED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'This OTP has expired. Please request a new OTP.');
  END IF;

  -- 5. Rate limiting / attempt check
  IF v_handover.locked_until IS NOT NULL AND now() < v_handover.locked_until THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCKED', 'error', 'Too many failed OTP attempts. Please initiate a new handover.');
  END IF;

  IF v_handover.attempts >= v_handover.max_attempts THEN
    UPDATE public.handovers
    SET status = 'FAILED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'MAX_ATTEMPTS', 'error', 'Maximum OTP verification attempts exceeded.');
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
        status = 'FAILED',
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

  -- 7. Lock the active session row (LEFT JOIN bookings for fingerprint-based sessions)
  SELECT ks.id, ks.current_holder, ks.booking_id, ks.status, ks.started_at,
         b.user_id AS booking_owner_id, b.start_time, b.duration_hours
  INTO v_session
  FROM public.key_sessions ks
  LEFT JOIN public.bookings b ON b.id = ks.booking_id
  WHERE ks.id = v_handover.session_id
  FOR UPDATE OF ks;

  IF NOT FOUND OR v_session.status != 'active' THEN
    UPDATE public.handovers
    SET status = 'FAILED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'SESSION_INACTIVE', 'error', 'The key-holding session is no longer active or key was already returned.');
  END IF;

  IF v_session.current_holder != v_handover.from_user_id THEN
    UPDATE public.handovers
    SET status = 'FAILED', updated_at = now()
    WHERE id = p_handover_id;

    RETURN jsonb_build_object('success', false, 'code', 'HOLDER_CHANGED', 'error', 'The sender is no longer the current key holder.');
  END IF;

  -- Check booking end time only if there is a linked booking and current holder is an ordinary member
  SELECT role INTO v_holder_role FROM public.profiles WHERE id = v_session.current_holder;
  IF v_session.booking_id IS NOT NULL
     AND v_session.start_time IS NOT NULL THEN
    v_end_time := v_session.start_time + (v_session.duration_hours || ' hours')::INTERVAL;
    IF COALESCE(v_holder_role, 'member') NOT IN ('execom', 'admin') AND now() >= v_end_time THEN
      UPDATE public.handovers
      SET status = 'EXPIRED', updated_at = now()
      WHERE id = p_handover_id;

      RETURN jsonb_build_object('success', false, 'code', 'SESSION_ENDED', 'error', 'The authorized booking period has ended.');
    END IF;
  END IF;

  -- 8. Confirm receiver is an eligible registered user & resolve metadata
  SELECT
    COALESCE(v_handover.from_email, email),
    COALESCE(NULLIF(trim(full_name), ''), email, 'Member')
  INTO v_from_email, v_from_name
  FROM public.profiles WHERE id = v_handover.from_user_id;

  SELECT
    COALESCE(v_handover.to_email, email),
    COALESCE(NULLIF(trim(full_name), ''), email, 'Member'),
    COALESCE(role, 'member')
  INTO v_to_email, v_to_name, v_to_role
  FROM public.profiles WHERE id = v_handover.to_user_id;

  IF NOT FOUND THEN
    UPDATE public.handovers SET status = 'FAILED', updated_at = now() WHERE id = p_handover_id;
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_RECEIVER', 'error', 'Receiver account is no longer available.');
  END IF;

  SELECT roll_number INTO v_to_roll
  FROM public.fingerprints
  WHERE user_id = v_handover.to_user_id AND enrollment_status = 'completed'
  ORDER BY created_at DESC
  LIMIT 1;

  v_orig_owner_id := COALESCE(v_handover.original_booking_owner_id, v_session.booking_owner_id, v_handover.from_user_id);

  -- 9. Atomic ownership transfer (preserve booking_id, started_at, status='active')
  UPDATE public.key_sessions
  SET
    current_holder = v_handover.to_user_id,
    holder_name = v_to_name,
    role = v_to_role,
    roll_number = v_to_roll,
    authentication_method = 'handover'
  WHERE id = v_session.id;

  UPDATE public.handovers
  SET
    status = 'SUCCESSFUL',
    otp_hash = NULL,
    otp_verified_at = now(),
    completed_at = now(),
    updated_at = now(),
    original_booking_owner_id = v_orig_owner_id,
    from_email = COALESCE(from_email, v_from_email),
    to_email = COALESCE(to_email, v_to_email)
  WHERE id = p_handover_id;

  INSERT INTO public.key_handover_history (
    session_id,
    original_booking_owner_id,
    previous_holder_id,
    new_holder_id,
    previous_holder_email,
    new_holder_email,
    handover_request_id,
    handover_timestamp,
    original_session_start,
    original_session_end,
    metadata
  ) VALUES (
    v_session.id,
    v_orig_owner_id,
    v_handover.from_user_id,
    v_handover.to_user_id,
    COALESCE(v_from_email, ''),
    COALESCE(v_to_email, ''),
    p_handover_id,
    now(),
    COALESCE(v_session.start_time, v_session.started_at),
    v_end_time,
    jsonb_build_object('verified_by', p_user_id, 'to_role', v_to_role)
  );

  INSERT INTO public.audit_logs (action, user_id, booking_id)
  VALUES (
    'Key Handover Completed: ' || v_from_name || ' -> ' || v_to_name,
    v_handover.to_user_id,
    v_session.booking_id
  );

  RETURN jsonb_build_object(
    'success', true,
    'session_id', v_session.id,
    'booking_id', v_session.booking_id,
    'from_user_id', v_handover.from_user_id,
    'to_user_id', v_handover.to_user_id,
    'from_name', v_from_name,
    'to_name', v_to_name,
    'from_email', v_from_email,
    'to_email', v_to_email,
    'to_role', v_to_role
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_and_complete_handover(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_and_complete_handover(UUID, UUID, TEXT, TEXT, TEXT) TO service_role;

-- 4. Consecutive Booking Seamless Session Transition
--    a) Update trigger close_key_session_on_booking_end so that if the current_holder
--       has an immediately consecutive confirmed booking starting at OLD booking's end time,
--       we transition key_sessions.booking_id instead of terminating the physical session.
CREATE OR REPLACE FUNCTION public.close_key_session_on_booking_end()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ks RECORD;
  v_old_end TIMESTAMPTZ;
  v_next_booking RECORD;
BEGIN
  IF NEW.status IN ('completed', 'cancelled', 'expired')
     AND NEW.status IS DISTINCT FROM OLD.status THEN

    v_old_end := NEW.start_time + (NEW.duration_hours || ' hours')::INTERVAL;

    FOR v_ks IN
      SELECT id, current_holder
      FROM public.key_sessions
      WHERE booking_id = NEW.id
        AND status = 'active'
      FOR UPDATE
    LOOP
      -- Only transition on natural completion/expiry (not manual cancellation)
      IF NEW.status IN ('completed', 'expired') AND v_ks.current_holder IS NOT NULL THEN
        SELECT id, start_time, duration_hours
        INTO v_next_booking
        FROM public.bookings
        WHERE user_id = v_ks.current_holder
          AND id != NEW.id
          AND status = 'confirmed'
          AND start_time >= (v_old_end - interval '1 minute')
          AND start_time <= (v_old_end + interval '1 minute')
        ORDER BY start_time ASC
        LIMIT 1;

        IF FOUND THEN
          UPDATE public.key_sessions
          SET booking_id = v_next_booking.id
          WHERE id = v_ks.id;

          INSERT INTO public.audit_logs (action, user_id, booking_id)
          VALUES (
            'Consecutive Session Transition: Key session seamlessly moved from booking ' || NEW.id || ' to ' || v_next_booking.id,
            v_ks.current_holder,
            v_next_booking.id
          );
          CONTINUE;
        END IF;
      END IF;

      -- No consecutive booking: close the active key session normally
      UPDATE public.key_sessions
      SET
        status = 'completed',
        ended_at = COALESCE(ended_at, now())
      WHERE id = v_ks.id;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

--    b) Cron-invocable atomic processor for active sessions whose original booking window
--       has ended and whose current_holder has an immediately consecutive confirmed booking.
CREATE OR REPLACE FUNCTION public.process_consecutive_session_transitions()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row RECORD;
  v_old_end TIMESTAMPTZ;
  v_next_booking RECORD;
  v_transitioned INT := 0;
BEGIN
  FOR v_row IN
    SELECT ks.id AS session_id, ks.booking_id, ks.current_holder, b.start_time, b.duration_hours
    FROM public.key_sessions ks
    JOIN public.bookings b ON b.id = ks.booking_id
    WHERE ks.status = 'active'
      AND ks.booking_id IS NOT NULL
      AND ks.current_holder IS NOT NULL
      AND b.status = 'confirmed'
      AND (b.start_time + (b.duration_hours || ' hours')::INTERVAL) <= now()
    FOR UPDATE OF ks
  LOOP
    v_old_end := v_row.start_time + (v_row.duration_hours || ' hours')::INTERVAL;

    SELECT id, start_time, duration_hours
    INTO v_next_booking
    FROM public.bookings
    WHERE user_id = v_row.current_holder
      AND id != v_row.booking_id
      AND status = 'confirmed'
      AND start_time >= (v_old_end - interval '1 minute')
      AND start_time <= (v_old_end + interval '1 minute')
    ORDER BY start_time ASC
    LIMIT 1;

    IF FOUND THEN
      -- Re-point active physical key_session to the consecutive booking FIRST
      UPDATE public.key_sessions
      SET booking_id = v_next_booking.id
      WHERE id = v_row.session_id
        AND status = 'active';

      -- Now mark the old booking completed (trigger will not close ks because ks.booking_id is already updated)
      UPDATE public.bookings
      SET status = 'completed'
      WHERE id = v_row.booking_id
        AND status = 'confirmed';

      INSERT INTO public.audit_logs (action, user_id, booking_id)
      VALUES (
        'Consecutive Session Transition: Active key session ' || v_row.session_id || ' transitioned to booking ' || v_next_booking.id,
        v_row.current_holder,
        v_next_booking.id
      );

      v_transitioned := v_transitioned + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'transitioned', v_transitioned);
END;
$$;

REVOKE ALL ON FUNCTION public.process_consecutive_session_transitions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_consecutive_session_transitions() TO service_role;
