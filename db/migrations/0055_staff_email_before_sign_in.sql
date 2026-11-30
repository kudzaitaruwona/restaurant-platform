-- #90: an owner can fix a staff member's email only while that person has
-- never signed in (staff.first_signed_in_at, S-42). Once they have, the email is
-- who they are, so it stays: nobody changes it, app_tenant and the table's owner
-- alike.
--
-- BEFORE, on the row as it is now: an UPDATE that waited on a sign-in recording
-- the first one sees that version, so a change racing a first sign-in loses.
-- Changing an email still ends any sessions (staff_end_sessions, 0006).
CREATE FUNCTION public.staff_email_fixed_once_signed_in() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'staff % has signed in, so their email can''t change', OLD.id
    USING ERRCODE = 'check_violation', CONSTRAINT = 'staff_email_fixed_once_signed_in';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.staff_email_fixed_once_signed_in() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER staff_email_fixed_once_signed_in
BEFORE UPDATE OF email ON public.staff
FOR EACH ROW
WHEN (OLD.first_signed_in_at IS NOT NULL AND NEW.email IS DISTINCT FROM OLD.email)
EXECUTE FUNCTION public.staff_email_fixed_once_signed_in();
