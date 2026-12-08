-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Preserve Booking Requests & History on Member Deletion
-- ====================================================================

-- 1. Add member snapshot columns to public.bookings
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS member_name TEXT,
  ADD COLUMN IF NOT EXISTS member_email TEXT,
  ADD COLUMN IF NOT EXISTS member_roll_number TEXT;

-- 2. Backfill existing bookings with member snapshot data
UPDATE public.bookings b
SET
  member_name = COALESCE(NULLIF(btrim(b.member_name), ''), p.full_name, p.email),
  member_email = COALESCE(NULLIF(btrim(b.member_email), ''), p.email),
  member_roll_number = COALESCE(
    NULLIF(btrim(b.member_roll_number), ''),
    (
      SELECT f.roll_number
      FROM public.fingerprints f
      WHERE f.user_id = b.user_id
      ORDER BY f.created_at DESC
      LIMIT 1
    )
  )
FROM public.profiles p
WHERE b.user_id = p.id;

-- 3. Trigger to populate member snapshot automatically on new bookings
CREATE OR REPLACE FUNCTION public.snapshot_booking_member_info()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name TEXT;
  v_email TEXT;
  v_roll TEXT;
BEGIN
  IF NEW.user_id IS NOT NULL THEN
    SELECT full_name, email INTO v_name, v_email
    FROM public.profiles
    WHERE id = NEW.user_id;

    SELECT roll_number INTO v_roll
    FROM public.fingerprints
    WHERE user_id = NEW.user_id
    ORDER BY created_at DESC
    LIMIT 1;

    NEW.member_name := COALESCE(NULLIF(btrim(NEW.member_name), ''), v_name, v_email);
    NEW.member_email := COALESCE(NULLIF(btrim(NEW.member_email), ''), v_email);
    NEW.member_roll_number := COALESCE(NULLIF(btrim(NEW.member_roll_number), ''), v_roll);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_snapshot_booking_member_info ON public.bookings;
CREATE TRIGGER tr_snapshot_booking_member_info
  BEFORE INSERT ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.snapshot_booking_member_info();

-- 4. Convert user-referencing FKs on historical tables to ON DELETE SET NULL
ALTER TABLE public.bookings
  ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_user_id_fkey;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;

ALTER TABLE public.key_sessions
  DROP CONSTRAINT IF EXISTS key_sessions_current_holder_fkey;
ALTER TABLE public.key_sessions
  ADD CONSTRAINT key_sessions_current_holder_fkey
  FOREIGN KEY (current_holder) REFERENCES public.profiles(id) ON DELETE SET NULL;

ALTER TABLE public.handovers
  ALTER COLUMN from_user_id DROP NOT NULL,
  ALTER COLUMN to_user_id DROP NOT NULL;
ALTER TABLE public.handovers
  DROP CONSTRAINT IF EXISTS handovers_from_user_id_fkey;
ALTER TABLE public.handovers
  ADD CONSTRAINT handovers_from_user_id_fkey
  FOREIGN KEY (from_user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE public.handovers
  DROP CONSTRAINT IF EXISTS handovers_to_user_id_fkey;
ALTER TABLE public.handovers
  ADD CONSTRAINT handovers_to_user_id_fkey
  FOREIGN KEY (to_user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'key_handover_history') THEN
    ALTER TABLE public.key_handover_history
      ALTER COLUMN previous_holder_id DROP NOT NULL,
      ALTER COLUMN new_holder_id DROP NOT NULL;
    ALTER TABLE public.key_handover_history
      DROP CONSTRAINT IF EXISTS key_handover_history_previous_holder_id_fkey;
    ALTER TABLE public.key_handover_history
      ADD CONSTRAINT key_handover_history_previous_holder_id_fkey
      FOREIGN KEY (previous_holder_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
    ALTER TABLE public.key_handover_history
      DROP CONSTRAINT IF EXISTS key_handover_history_new_holder_id_fkey;
    ALTER TABLE public.key_handover_history
      ADD CONSTRAINT key_handover_history_new_holder_id_fkey
      FOREIGN KEY (new_holder_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'execom_attendance_logs') THEN
    ALTER TABLE public.execom_attendance_logs ALTER COLUMN user_id DROP NOT NULL;
    ALTER TABLE public.execom_attendance_logs DROP CONSTRAINT IF EXISTS execom_attendance_logs_user_id_fkey;
    ALTER TABLE public.execom_attendance_logs
      ADD CONSTRAINT execom_attendance_logs_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'execom_key_access_logs') THEN
    ALTER TABLE public.execom_key_access_logs ALTER COLUMN user_id DROP NOT NULL;
    ALTER TABLE public.execom_key_access_logs DROP CONSTRAINT IF EXISTS execom_key_access_logs_user_id_fkey;
    ALTER TABLE public.execom_key_access_logs
      ADD CONSTRAINT execom_key_access_logs_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 5. Update admin_delete_user RPC to allow deleting members with booking history
--    while snapshotting & preserving all booking requests and audit records.
CREATE OR REPLACE FUNCTION public.admin_delete_user(target_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  caller_role TEXT;
  target_role TEXT;
  target_name TEXT;
  target_email TEXT;
  target_roll TEXT;
  admin_count INT;
  active_session_count INT;
BEGIN
  SELECT role INTO caller_role FROM public.profiles WHERE id = auth.uid();
  IF caller_role != 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only admins can delete users.';
  END IF;

  IF target_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Unauthorized: You cannot delete your own account.';
  END IF;

  SELECT role, full_name, email INTO target_role, target_name, target_email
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

  SELECT roll_number INTO target_roll
  FROM public.fingerprints
  WHERE user_id = target_user_id
  ORDER BY created_at DESC
  LIMIT 1;

  -- Ensure all bookings for this user have up-to-date member snapshot before user_id becomes NULL
  UPDATE public.bookings
  SET
    member_name = COALESCE(NULLIF(btrim(member_name), ''), target_name, target_email),
    member_email = COALESCE(NULLIF(btrim(member_email), ''), target_email),
    member_roll_number = COALESCE(NULLIF(btrim(member_roll_number), ''), target_roll)
  WHERE user_id = target_user_id;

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
