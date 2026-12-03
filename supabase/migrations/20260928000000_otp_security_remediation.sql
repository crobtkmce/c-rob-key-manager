-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Comprehensive OTP Security Remediation
-- Fixes: P0 (Atomic Consumption, Status Check, Rate Limiting, Fail-Closed)
--        P1 (Hash Masking/RLS, Locker Binding)
--        P2 (Status Change Invalidation Trigger, Duplicate OTP Prevention)
--        P3 (Hardware Credential Table, Expired OTP Cleanup)
-- ====================================================================

-- 1. Additive Locker/Device Association (Fix 7)
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS locker_id TEXT NOT NULL DEFAULT 'MAIN_DOOR_1';

ALTER TABLE public.otps
  ADD COLUMN IF NOT EXISTS locker_id TEXT NOT NULL DEFAULT 'MAIN_DOOR_1';

CREATE INDEX IF NOT EXISTS otps_locker_id_idx ON public.otps(locker_id);

-- 2. Hardware Rate Limiting Table (Fix 4)
CREATE TABLE IF NOT EXISTS public.hardware_rate_limits (
  device_id TEXT PRIMARY KEY,
  failed_attempts INT NOT NULL DEFAULT 0,
  first_failure_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failure_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ
);

ALTER TABLE public.hardware_rate_limits ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.hardware_rate_limits TO service_role;
REVOKE ALL ON public.hardware_rate_limits FROM authenticated, anon;

-- 3. Hardware Devices Credential Architecture (Fix 10)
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

INSERT INTO public.hardware_devices (device_id, name, is_active)
VALUES ('MAIN_DOOR_1', 'C-ROB Lab Main Door Key Locker', true)
ON CONFLICT (device_id) DO NOTHING;

INSERT INTO public.hardware_rate_limits (device_id, failed_attempts, first_failure_at, last_failure_at, locked_until)
VALUES ('MAIN_DOOR_1', 0, now(), now(), NULL)
ON CONFLICT (device_id) DO NOTHING;

-- 4. Prevent Duplicate Active OTPs for the Same Booking (Fix 9)
CREATE UNIQUE INDEX IF NOT EXISTS otps_active_booking_unique_idx
ON public.otps (booking_id)
WHERE (used_at IS NULL);

-- 5. Prevent OTP Hash Extraction via PostgREST / RLS (Fix 5)
-- Revoke table-level SELECT on otps from authenticated, and grant only non-sensitive columns
REVOKE SELECT ON public.otps FROM authenticated;
GRANT SELECT (id, booking_id, locker_id, valid_from, valid_until, used_at, attempts, last_attempt, locked_until, created_at)
ON public.otps TO authenticated;

-- 6. Immediate Invalidation of OTP on Booking Cancellation or Status Change (Fix 8)
CREATE OR REPLACE FUNCTION public.invalidate_otp_on_booking_status_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- If status changes from confirmed to any non-active state, immediately expire active OTPs
  IF NEW.status IN ('cancelled', 'expired', 'entry_only') AND OLD.status = 'confirmed' THEN
    UPDATE public.otps
    SET valid_until = now()
    WHERE booking_id = NEW.id
      AND valid_until > now()
      AND used_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_invalidate_otp_on_status_change ON public.bookings;
CREATE TRIGGER tr_invalidate_otp_on_status_change
AFTER UPDATE OF status ON public.bookings
FOR EACH ROW
EXECUTE FUNCTION public.invalidate_otp_on_booking_status_change();

-- 7. Atomic OTP Validation, Consumption, Booking Status Check & Rate Limiting RPC (Fix 2, 3, 4, 7)
CREATE OR REPLACE FUNCTION public.validate_and_consume_otp(
  p_otp_hash TEXT,
  p_legacy_hash TEXT DEFAULT NULL,
  p_esp32_id TEXT DEFAULT 'MAIN_DOOR_1',
  p_max_failures INT DEFAULT 5,
  p_window_minutes INT DEFAULT 5,
  p_lockout_minutes INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_device_record public.hardware_rate_limits%ROWTYPE;
  v_otp_id UUID;
  v_booking_id UUID;
  v_booking_status TEXT;
  v_locker_id TEXT;
  v_attempts INT;
  v_first_fail TIMESTAMPTZ;
  v_locked_until TIMESTAMPTZ;
BEGIN
  -- A. Check Rate Limiting for Device
  SELECT * INTO v_device_record
  FROM public.hardware_rate_limits
  WHERE device_id = p_esp32_id
  FOR UPDATE;

  IF FOUND AND v_device_record.locked_until IS NOT NULL AND v_device_record.locked_until > v_now THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'DEVICE_LOCKED',
      'locked_until', v_device_record.locked_until
    );
  END IF;

  -- B. Atomically Find and Lock Matching OTP & Verified Booking
  SELECT o.id, o.booking_id, o.locker_id, b.status
  INTO v_otp_id, v_booking_id, v_locker_id, v_booking_status
  FROM public.otps o
  JOIN public.bookings b ON b.id = o.booking_id
  WHERE (o.otp_hash = p_otp_hash OR (p_legacy_hash IS NOT NULL AND o.otp_hash = p_legacy_hash))
    AND o.used_at IS NULL
    AND o.valid_from <= v_now
    AND o.valid_until > v_now
    AND (o.locked_until IS NULL OR o.locked_until <= v_now)
  FOR UPDATE OF o;

  -- C. Validate Booking Status and Locker Device Binding
  IF v_otp_id IS NOT NULL AND v_booking_status = 'confirmed' AND (v_locker_id IS NULL OR v_locker_id = p_esp32_id) THEN
    -- Mark OTP as used atomically
    UPDATE public.otps
    SET used_at = v_now
    WHERE id = v_otp_id;

    -- Reset device failed attempt counters on success
    INSERT INTO public.hardware_rate_limits (device_id, failed_attempts, first_failure_at, last_failure_at, locked_until)
    VALUES (p_esp32_id, 0, v_now, v_now, NULL)
    ON CONFLICT (device_id) DO UPDATE
    SET failed_attempts = 0, locked_until = NULL;

    RETURN jsonb_build_object(
      'success', true,
      'booking_id', v_booking_id,
      'unlock_duration', 5000
    );
  END IF;

  -- D. Failed Attempt -> Update Rate Limiting Counters (Atomic & Concurrency-Safe)
  IF v_device_record.device_id IS NULL THEN
    INSERT INTO public.hardware_rate_limits (device_id, failed_attempts, first_failure_at, last_failure_at, locked_until)
    VALUES (
      p_esp32_id,
      1,
      v_now,
      v_now,
      CASE WHEN 1 >= p_max_failures THEN v_now + (p_lockout_minutes || ' minutes')::interval ELSE NULL END
    )
    ON CONFLICT (device_id) DO UPDATE
    SET failed_attempts = CASE
          WHEN hardware_rate_limits.first_failure_at < v_now - (p_window_minutes || ' minutes')::interval THEN 1
          ELSE hardware_rate_limits.failed_attempts + 1
        END,
        first_failure_at = CASE
          WHEN hardware_rate_limits.first_failure_at < v_now - (p_window_minutes || ' minutes')::interval THEN v_now
          ELSE hardware_rate_limits.first_failure_at
        END,
        last_failure_at = v_now,
        locked_until = CASE
          WHEN (CASE
                  WHEN hardware_rate_limits.first_failure_at < v_now - (p_window_minutes || ' minutes')::interval THEN 1
                  ELSE hardware_rate_limits.failed_attempts + 1
                END) >= p_max_failures
          THEN v_now + (p_lockout_minutes || ' minutes')::interval
          ELSE NULL
        END
    RETURNING failed_attempts, first_failure_at, locked_until
    INTO v_attempts, v_first_fail, v_locked_until;
  ELSE
    IF v_device_record.first_failure_at < v_now - (p_window_minutes || ' minutes')::interval THEN
      v_attempts := 1;
      v_first_fail := v_now;
      v_locked_until := CASE WHEN 1 >= p_max_failures THEN v_now + (p_lockout_minutes || ' minutes')::interval ELSE NULL END;
    ELSE
      v_attempts := v_device_record.failed_attempts + 1;
      v_first_fail := v_device_record.first_failure_at;
      IF v_attempts >= p_max_failures THEN
        v_locked_until := v_now + (p_lockout_minutes || ' minutes')::interval;
      ELSE
        v_locked_until := NULL;
      END IF;
    END IF;

    UPDATE public.hardware_rate_limits
    SET failed_attempts = v_attempts,
        first_failure_at = v_first_fail,
        last_failure_at = v_now,
        locked_until = v_locked_until
    WHERE device_id = p_esp32_id;
  END IF;

  RETURN jsonb_build_object(
    'success', false,
    'error', 'INVALID_OR_EXPIRED_OTP',
    'is_locked', (v_locked_until IS NOT NULL AND v_locked_until > v_now)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.validate_and_consume_otp FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION public.validate_and_consume_otp TO service_role;

-- 8. Retention Cleanup Function (Fix 11)
CREATE OR REPLACE FUNCTION public.cleanup_expired_otps(p_retention_days INT DEFAULT 7)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT;
BEGIN
  DELETE FROM public.otps
  WHERE valid_until < (now() - (p_retention_days || ' days')::interval)
    AND (used_at IS NOT NULL OR valid_until < (now() - interval '1 day'));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_expired_otps(INT) FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_otps(INT) TO service_role;
