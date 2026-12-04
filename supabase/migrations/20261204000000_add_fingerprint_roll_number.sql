-- ====================================================================
-- C-ROB Smart Key Locker
-- Migration: Add roll_number column to public.fingerprints
-- ====================================================================

-- 1. Add roll_number column (initially nullable for safe backfill)
ALTER TABLE public.fingerprints
  ADD COLUMN IF NOT EXISTS roll_number TEXT;

-- 2. Backfill existing records using actual fingerprint_id
--    Preserves any existing non-empty roll_number and all customized names.
UPDATE public.fingerprints
SET roll_number = 'ROLLNO' || fingerprint_id::text
WHERE roll_number IS NULL OR btrim(roll_number) = '';

-- 3. Trim any leading/trailing whitespace on existing roll_numbers
UPDATE public.fingerprints
SET roll_number = btrim(roll_number)
WHERE roll_number <> btrim(roll_number);

-- 4. Enforce NOT NULL and non-empty check constraint
ALTER TABLE public.fingerprints
  ALTER COLUMN roll_number SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'fingerprints'
      AND con.conname = 'fingerprints_roll_number_not_empty'
  ) THEN
    ALTER TABLE public.fingerprints
      ADD CONSTRAINT fingerprints_roll_number_not_empty
      CHECK (btrim(roll_number) <> '');
  END IF;
END $$;

-- 5. Case-insensitive uniqueness per device (prevents accidental duplicate roll numbers)
CREATE UNIQUE INDEX IF NOT EXISTS idx_fingerprints_device_roll_number_unique
  ON public.fingerprints (device_id, lower(btrim(roll_number)));

-- 6. Trigger to auto-populate default roll_number on INSERT if omitted/blank
--    and normalize whitespace on INSERT/UPDATE.
CREATE OR REPLACE FUNCTION public.set_fingerprint_default_roll_number()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' AND (NEW.roll_number IS NULL OR btrim(NEW.roll_number) = '') THEN
    NEW.roll_number := 'ROLLNO' || NEW.fingerprint_id::text;
  ELSE
    NEW.roll_number := btrim(NEW.roll_number);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_fingerprints_default_roll_number ON public.fingerprints;
CREATE TRIGGER tr_fingerprints_default_roll_number
BEFORE INSERT OR UPDATE ON public.fingerprints
FOR EACH ROW
EXECUTE FUNCTION public.set_fingerprint_default_roll_number();
