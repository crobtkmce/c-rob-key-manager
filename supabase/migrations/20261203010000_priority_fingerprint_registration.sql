-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Priority Fingerprint Registration & Command Supersession
-- ====================================================================

-- 1. Extend device_commands status constraint to support cancelled and superseded
DO $$
DECLARE
  v_constraint_name text;
BEGIN
  SELECT con.conname INTO v_constraint_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'device_commands'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) ILIKE '%status%';

  IF v_constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.device_commands DROP CONSTRAINT %I', v_constraint_name);
  END IF;
END $$;

ALTER TABLE public.device_commands
  ADD CONSTRAINT device_commands_status_check
  CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled', 'superseded'));

-- 2. Add priority, supersession, cancellation, and progress tracking columns
ALTER TABLE public.device_commands
  ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS superseded_by UUID REFERENCES public.device_commands(command_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS progress_stage TEXT;

-- 3. Priority-ordered polling index
CREATE INDEX IF NOT EXISTS idx_device_commands_device_status_priority_created
  ON public.device_commands(device_id, status, priority DESC, created_at ASC);

-- 4. Prevent concurrent ENROLL_FINGERPRINT commands on the same device
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_commands_one_active_enroll
  ON public.device_commands(device_id)
  WHERE (command_type = 'ENROLL_FINGERPRINT' AND status IN ('pending', 'processing'));

-- 5. Transaction-safe priority enrollment RPC
--    - Serializes on the hardware_devices row (FOR UPDATE)
--    - Rejects duplicate concurrent ENROLL_FINGERPRINT requests
--    - Supersedes all existing pending commands (preserving history)
--    - Requests cancellation on any processing interruptible commands
--    - Inserts the new priority=100 ENROLL_FINGERPRINT command
CREATE OR REPLACE FUNCTION public.enqueue_priority_enroll_command(
  p_device_id TEXT,
  p_requested_by UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_device public.hardware_devices%ROWTYPE;
  v_existing_enroll public.device_commands%ROWTYPE;
  v_new_command public.device_commands%ROWTYPE;
  v_superseded_count INTEGER := 0;
  v_interrupted_count INTEGER := 0;
  v_now TIMESTAMPTZ := now();
BEGIN
  -- Lock device row to serialize concurrent command submissions
  SELECT * INTO v_device
  FROM public.hardware_devices
  WHERE device_id = p_device_id
  FOR UPDATE;

  IF NOT FOUND OR NOT v_device.is_active THEN
    RAISE EXCEPTION 'Device % not found or inactive', p_device_id;
  END IF;

  -- Prevent duplicate active fingerprint registration
  SELECT * INTO v_existing_enroll
  FROM public.device_commands
  WHERE device_id = p_device_id
    AND command_type = 'ENROLL_FINGERPRINT'
    AND status IN ('pending', 'processing')
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'already_active', true,
      'command', to_jsonb(v_existing_enroll)
    );
  END IF;

  -- Check if any processing command will need interruption
  SELECT COUNT(*) INTO v_interrupted_count
  FROM public.device_commands
  WHERE device_id = p_device_id
    AND status = 'processing'
    AND command_type <> 'ENROLL_FINGERPRINT';

  -- Insert the high-priority enrollment command first so we have its command_id
  INSERT INTO public.device_commands (
    device_id,
    command_type,
    payload,
    status,
    priority,
    progress_stage,
    created_by
  )
  VALUES (
    p_device_id,
    'ENROLL_FINGERPRINT',
    jsonb_build_object(
      'lcd_message', 'Register Finger',
      'requested_by', p_requested_by,
      'priority', 100,
      'interrupt_active', v_interrupted_count > 0
    ),
    'pending',
    100,
    CASE WHEN v_interrupted_count > 0 THEN 'interrupting' ELSE 'requested' END,
    p_requested_by
  )
  RETURNING * INTO v_new_command;

  -- Supersede all pending non-enroll commands (preserving history)
  WITH superseded_rows AS (
    UPDATE public.device_commands
    SET
      status = 'superseded',
      superseded_by = v_new_command.command_id,
      error_message = 'Superseded by priority fingerprint registration',
      completed_at = v_now
    WHERE device_id = p_device_id
      AND command_id <> v_new_command.command_id
      AND status = 'pending'
    RETURNING command_id, command_type, payload
  )
  SELECT COUNT(*) INTO v_superseded_count FROM superseded_rows;

  -- Revert any fingerprints stuck in 'deleting' for superseded pending DELETE commands
  UPDATE public.fingerprints fp
  SET enrollment_status = 'completed'
  FROM public.device_commands dc
  WHERE dc.superseded_by = v_new_command.command_id
    AND dc.status = 'superseded'
    AND dc.command_type = 'DELETE_FINGERPRINT'
    AND (dc.payload->>'record_id') IS NOT NULL
    AND fp.id = (dc.payload->>'record_id')::uuid
    AND fp.enrollment_status = 'deleting';

  -- Request cancellation on any currently processing command
  IF v_interrupted_count > 0 THEN
    UPDATE public.device_commands
    SET
      cancel_requested_at = COALESCE(cancel_requested_at, v_now),
      superseded_by = v_new_command.command_id
    WHERE device_id = p_device_id
      AND command_id <> v_new_command.command_id
      AND status = 'processing';
  END IF;

  RETURN jsonb_build_object(
    'already_active', false,
    'command', to_jsonb(v_new_command),
    'superseded_count', v_superseded_count,
    'interrupted_count', v_interrupted_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_priority_enroll_command(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_priority_enroll_command(TEXT, UUID) TO service_role;
