-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Add uppercase-normalized position column to fingerprints
-- ====================================================================

ALTER TABLE public.fingerprints
  ADD COLUMN IF NOT EXISTS position TEXT;

-- Normalize any existing values to trimmed UPPERCASE
UPDATE public.fingerprints
SET position = NULLIF(upper(btrim(position)), '')
WHERE position IS NOT NULL;

-- Enforce trimmed UPPERCASE at the database layer on INSERT/UPDATE
CREATE OR REPLACE FUNCTION public.normalize_fingerprint_position()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.position IS NOT NULL THEN
    NEW.position := NULLIF(upper(btrim(NEW.position)), '');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_normalize_fingerprint_position ON public.fingerprints;
CREATE TRIGGER tr_normalize_fingerprint_position
  BEFORE INSERT OR UPDATE OF position ON public.fingerprints
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_fingerprint_position();
