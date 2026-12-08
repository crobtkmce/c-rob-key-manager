-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Auto-close active key_sessions when linked booking ends
-- ====================================================================

CREATE OR REPLACE FUNCTION public.close_key_session_on_booking_end()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IN ('completed', 'cancelled', 'expired')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    UPDATE public.key_sessions
    SET
      status = 'completed',
      ended_at = COALESCE(ended_at, now())
    WHERE booking_id = NEW.id
      AND status = 'active';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_close_key_session_on_booking_end ON public.bookings;
CREATE TRIGGER tr_close_key_session_on_booking_end
  AFTER UPDATE OF status ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.close_key_session_on_booking_end();

-- One-time cleanup: close any stale active key_sessions whose linked booking already ended
UPDATE public.key_sessions ks
SET
  status = 'completed',
  ended_at = COALESCE(ks.ended_at, now())
FROM public.bookings b
WHERE ks.booking_id = b.id
  AND ks.status = 'active'
  AND b.status IN ('completed', 'cancelled', 'expired');
