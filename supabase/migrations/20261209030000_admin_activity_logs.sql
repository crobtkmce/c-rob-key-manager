-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Dedicated Admin Activity Logs (Fourth Logging Tier)
-- ====================================================================

CREATE TABLE IF NOT EXISTS public.admin_activity_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  admin_name TEXT,
  admin_email TEXT,
  admin_role TEXT NOT NULL DEFAULT 'admin',
  action_category TEXT NOT NULL CHECK (
    action_category IN ('fingerprint', 'member', 'execom', 'admin', 'key', 'booking', 'system')
  ),
  action_type TEXT NOT NULL,
  target_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  target_name TEXT,
  target_email TEXT,
  target_record_id TEXT,
  previous_value TEXT,
  new_value TEXT,
  status TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'failed')),
  details TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_activity_logs_created_at
  ON public.admin_activity_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_activity_logs_admin_id
  ON public.admin_activity_logs (admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_activity_logs_category
  ON public.admin_activity_logs (action_category);
CREATE INDEX IF NOT EXISTS idx_admin_activity_logs_action_type
  ON public.admin_activity_logs (action_type);
CREATE INDEX IF NOT EXISTS idx_admin_activity_logs_status
  ON public.admin_activity_logs (status);

ALTER TABLE public.admin_activity_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.admin_activity_logs FROM anon, PUBLIC;
GRANT SELECT ON public.admin_activity_logs TO authenticated;
GRANT ALL ON public.admin_activity_logs TO service_role;

DROP POLICY IF EXISTS "Only admins can view admin activity logs" ON public.admin_activity_logs;
CREATE POLICY "Only admins can view admin activity logs"
  ON public.admin_activity_logs
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

DROP POLICY IF EXISTS "No client inserts on admin activity logs" ON public.admin_activity_logs;
CREATE POLICY "No client inserts on admin activity logs"
  ON public.admin_activity_logs
  FOR INSERT TO authenticated
  WITH CHECK (false);

DROP POLICY IF EXISTS "No client updates on admin activity logs" ON public.admin_activity_logs;
CREATE POLICY "No client updates on admin activity logs"
  ON public.admin_activity_logs
  FOR UPDATE TO authenticated
  USING (false);

DROP POLICY IF EXISTS "No client deletes on admin activity logs" ON public.admin_activity_logs;
CREATE POLICY "No client deletes on admin activity logs"
  ON public.admin_activity_logs
  FOR DELETE TO authenticated
  USING (false);

-- Route admin_update_user_role to admin_activity_logs (not Member Logs / audit_logs)
CREATE OR REPLACE FUNCTION public.admin_update_user_role(target_user_id UUID, new_role TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_role TEXT;
  caller_name TEXT;
  caller_email TEXT;
  old_role TEXT;
  target_name TEXT;
  target_email TEXT;
  admin_count INT;
  v_category TEXT;
BEGIN
  SELECT role, full_name, email INTO caller_role, caller_name, caller_email
  FROM public.profiles WHERE id = auth.uid();

  IF caller_role != 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only admins can change roles.';
  END IF;

  IF target_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Unauthorized: You cannot change your own role.';
  END IF;

  IF new_role NOT IN ('member', 'execom', 'admin') THEN
    RAISE EXCEPTION 'Invalid role specified.';
  END IF;

  SELECT role, full_name, email INTO old_role, target_name, target_email
  FROM public.profiles WHERE id = target_user_id;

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

  v_category := CASE
    WHEN new_role = 'admin' OR old_role = 'admin' THEN 'admin'
    WHEN new_role = 'execom' OR old_role = 'execom' THEN 'execom'
    ELSE 'member'
  END;

  INSERT INTO public.admin_activity_logs (
    admin_id, admin_name, admin_email, admin_role,
    action_category, action_type,
    target_user_id, target_name, target_email, target_record_id,
    previous_value, new_value, status, details
  ) VALUES (
    auth.uid(), caller_name, caller_email, caller_role,
    v_category, 'Role Updated',
    target_user_id, target_name, target_email, target_user_id::text,
    upper(old_role), upper(new_role), 'success',
    'Changed role for ' || COALESCE(target_name, target_email, target_user_id::text) || ' from ' || old_role || ' to ' || new_role
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_update_user_role(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_update_user_role(UUID, TEXT) TO authenticated;

-- Route admin_delete_user to admin_activity_logs (not Member Logs / audit_logs)
CREATE OR REPLACE FUNCTION public.admin_delete_user(target_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  caller_role TEXT;
  caller_name TEXT;
  caller_email TEXT;
  target_role TEXT;
  target_name TEXT;
  target_email TEXT;
  target_roll TEXT;
  admin_count INT;
  active_session_count INT;
  v_category TEXT;
  v_action_type TEXT;
BEGIN
  SELECT role, full_name, email INTO caller_role, caller_name, caller_email
  FROM public.profiles WHERE id = auth.uid();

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

  UPDATE public.bookings
  SET
    member_name = COALESCE(NULLIF(btrim(member_name), ''), target_name, target_email),
    member_email = COALESCE(NULLIF(btrim(member_email), ''), target_email),
    member_roll_number = COALESCE(NULLIF(btrim(member_roll_number), ''), target_roll)
  WHERE user_id = target_user_id;

  v_category := CASE
    WHEN target_role = 'admin' THEN 'admin'
    WHEN target_role = 'execom' THEN 'execom'
    ELSE 'member'
  END;
  v_action_type := CASE
    WHEN target_role = 'admin' THEN 'Admin Removed'
    WHEN target_role = 'execom' THEN 'Execom Deleted'
    ELSE 'Member Deleted'
  END;

  INSERT INTO public.admin_activity_logs (
    admin_id, admin_name, admin_email, admin_role,
    action_category, action_type,
    target_user_id, target_name, target_email, target_record_id,
    previous_value, new_value, status, details
  ) VALUES (
    auth.uid(), caller_name, caller_email, caller_role,
    v_category, v_action_type,
    target_user_id, target_name, target_email, target_user_id::text,
    upper(target_role), 'DELETED', 'success',
    'Deleted ' || target_role || ' account: ' || COALESCE(target_name, target_email, target_user_id::text)
  );

  DELETE FROM auth.users WHERE id = target_user_id;

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_delete_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delete_user(UUID) TO authenticated;
