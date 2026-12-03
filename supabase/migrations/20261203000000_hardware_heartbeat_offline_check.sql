-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Scheduled Offline Checker (5s check / 15s offline threshold)
-- ====================================================================

-- 1. Idempotent server-side function to mark stale devices OFFLINE.
--    Uses database now(), avoids unnecessary UPDATEs when already offline,
--    and preserves existing RLS policies and table permissions.
CREATE OR REPLACE FUNCTION public.mark_stale_hardware_devices_offline()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated_count integer;
BEGIN
  UPDATE public.hardware_devices
  SET
    is_online = false,
    current_operation = 'idle'
  WHERE is_online = true
    AND (
      COALESCE(last_seen_at, last_heartbeat_at) IS NULL
      OR now() - COALESCE(last_seen_at, last_heartbeat_at) > INTERVAL '15 seconds'
    );

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  RETURN v_updated_count;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_stale_hardware_devices_offline() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_stale_hardware_devices_offline() TO service_role;

-- 2. Schedule every 5 seconds via pg_cron (>= 1.5 interval syntax).
--    If pg_cron on the target instance does not support sub-minute intervals,
--    avoid silently failing and fall back to the 1-minute cron minimum.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'mark-stale-hardware-devices-offline'
    ) THEN
      PERFORM cron.unschedule('mark-stale-hardware-devices-offline');
    END IF;

    BEGIN
      PERFORM cron.schedule(
        'mark-stale-hardware-devices-offline',
        '5 seconds',
        'SELECT public.mark_stale_hardware_devices_offline();'
      );
    EXCEPTION
      WHEN OTHERS THEN
        RAISE NOTICE 'pg_cron 5-second interval unsupported (%). Falling back to 1-minute schedule.', SQLERRM;
        PERFORM cron.schedule(
          'mark-stale-hardware-devices-offline',
          '* * * * *',
          'SELECT public.mark_stale_hardware_devices_offline();'
        );
    END;
  ELSE
    RAISE NOTICE 'pg_cron extension is not enabled; schedule or invoke public.mark_stale_hardware_devices_offline() externally every 5 seconds.';
  END IF;
END $$;
