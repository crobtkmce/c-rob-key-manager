-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Handover Fingerprint Session Fix, RBAC & Audit Hardening
-- ====================================================================

-- 1. Allow notifications without a booking_id (e.g., fingerprint-based handovers)
ALTER TABLE public.notifications
  ALTER COLUMN booking_id DROP NOT NULL;

-- 2. Update verify_and_complete_handover to:
--    a) Support fingerprint-based key_sessions where booking_id IS NULL (LEFT JOIN)
--    b) Update holder_name, role, roll_number, and authentication_method on key_sessions
--       so all dashboards immediately reflect the new key holder.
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
  v_to_name TEXT;
  v_to_role TEXT;
  v_to_roll TEXT;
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

  -- 7. Lock the active session row (LEFT JOIN bookings for fingerprint-based sessions)
  SELECT ks.id, ks.current_holder, ks.booking_id, ks.status, b.start_time, b.duration_hours
  INTO v_session
  FROM public.key_sessions ks
  LEFT JOIN public.bookings b ON b.id = ks.booking_id
  WHERE ks.id = v_handover.session_id
  FOR UPDATE OF ks;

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

  -- Check booking end time only if there is a linked booking and current holder is an ordinary member
  SELECT role INTO v_holder_role FROM public.profiles WHERE id = v_session.current_holder;
  IF v_session.booking_id IS NOT NULL
     AND v_session.start_time IS NOT NULL
     AND COALESCE(v_holder_role, 'member') NOT IN ('execom', 'admin') THEN
    v_end_time := v_session.start_time + (v_session.duration_hours || ' hours')::INTERVAL;
    IF now() >= v_end_time THEN
      UPDATE public.handovers
      SET status = 'EXPIRED', updated_at = now()
      WHERE id = p_handover_id;

      RETURN jsonb_build_object('success', false, 'code', 'SESSION_ENDED', 'error', 'The authorized booking period has ended.');
    END IF;
  END IF;

  -- 8. Resolve emails, names, role, and roll number for session & audit history
  SELECT COALESCE(v_handover.from_email, email) INTO v_from_email
  FROM public.profiles WHERE id = v_handover.from_user_id;

  SELECT
    COALESCE(v_handover.to_email, email),
    COALESCE(NULLIF(trim(full_name), ''), email, 'Member'),
    COALESCE(role, 'member')
  INTO v_to_email, v_to_name, v_to_role
  FROM public.profiles WHERE id = p_user_id;

  SELECT roll_number INTO v_to_roll
  FROM public.fingerprints
  WHERE user_id = p_user_id AND enrollment_status = 'completed'
  ORDER BY created_at DESC
  LIMIT 1;

  -- 9. Execute atomic ownership transfer & immutable audit record
  UPDATE public.key_sessions
  SET
    current_holder = p_user_id,
    holder_name = v_to_name,
    role = v_to_role,
    roll_number = v_to_roll,
    authentication_method = 'handover'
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

-- 3. Harden admin_update_user_role: prevent demoting the last active admin
CREATE OR REPLACE FUNCTION public.admin_update_user_role(target_user_id UUID, new_role TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_role TEXT;
  old_role TEXT;
  admin_count INT;
BEGIN
  SELECT role INTO caller_role FROM public.profiles WHERE id = auth.uid();
  IF caller_role != 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only admins can change roles.';
  END IF;

  IF target_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Unauthorized: You cannot change your own role.';
  END IF;

  IF new_role NOT IN ('member', 'execom', 'admin') THEN
    RAISE EXCEPTION 'Invalid role specified.';
  END IF;

  SELECT role INTO old_role FROM public.profiles WHERE id = target_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user profile not found.';
  END IF;

  IF old_role = 'admin' AND new_role != 'admin' THEN
    SELECT COUNT(*) INTO admin_count FROM public.profiles WHERE role = 'admin';
    IF admin_count <= 1 THEN
      RAISE EXCEPTION 'Cannot demote the last active administrator.';
    END IF;
  END IF;

  UPDATE public.profiles SET role = new_role WHERE id = target_user_id;

  INSERT INTO public.audit_logs (action, user_id)
  VALUES (
    'Role changed from ' || old_role || ' to ' || new_role || ' for target user ' || target_user_id,
    auth.uid()
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_update_user_role(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_update_user_role(UUID, TEXT) TO authenticated;

-- 4. Update admin_delete_user:
--    - Admin-only
--    - Prevent deleting self or last active admin
--    - Preserve historical bookings & handover records
--    - Log to public.audit_logs
CREATE OR REPLACE FUNCTION public.admin_delete_user(target_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  caller_role TEXT;
  target_role TEXT;
  target_email TEXT;
  admin_count INT;
  booking_count INT;
  handover_count INT;
  active_session_count INT;
BEGIN
  SELECT role INTO caller_role FROM public.profiles WHERE id = auth.uid();
  IF caller_role != 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only admins can delete users.';
  END IF;

  IF target_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Unauthorized: You cannot delete your own account.';
  END IF;

  SELECT role, email INTO target_role, target_email
  FROM public.profiles WHERE id = target_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user profile not found.';
  END IF;

  IF target_role = 'admin' THEN
    SELECT COUNT(*) INTO admin_count FROM public.profiles WHERE role = 'admin';
    IF admin_count <= 1 THEN
      RAISE EXCEPTION 'Cannot remove the last active administrator.';
    END IF;
  END IF;

  SELECT COUNT(*) INTO active_session_count
  FROM public.key_sessions
  WHERE current_holder = target_user_id AND status = 'active';
  IF active_session_count > 0 THEN
    RAISE EXCEPTION 'Deletion blocked: User currently holds an active key session.';
  END IF;

  SELECT COUNT(*) INTO booking_count FROM public.bookings WHERE user_id = target_user_id;
  IF booking_count > 0 THEN
    RAISE EXCEPTION 'Deletion blocked: User has % historical booking(s) required for auditing.', booking_count;
  END IF;

  SELECT COUNT(*) INTO handover_count
  FROM public.key_handover_history
  WHERE previous_holder_id = target_user_id OR new_holder_id = target_user_id;
  IF handover_count > 0 THEN
    RAISE EXCEPTION 'Deletion blocked: User has % handover audit record(s) required for auditing.', handover_count;
  END IF;

  INSERT INTO public.audit_logs (action, user_id)
  VALUES (
    'User deleted: ' || COALESCE(target_email, target_user_id::text) || ' (role: ' || target_role || ')',
    auth.uid()
  );

  DELETE FROM auth.users WHERE id = target_user_id;

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_delete_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delete_user(UUID) TO authenticated;
