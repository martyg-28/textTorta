-- Look a user up by id for tt_system: the session cookie carries only the user id, so /api/me and the
-- pages need the current email and verified flag from the database (the identity provider is the
-- authority; system_upsert_user refreshes them at every sign-in). Never returns auth_subject.
CREATE FUNCTION system_get_user(p_user_id uuid)
RETURNS TABLE (o_user_id uuid, o_email text, o_email_verified boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.email, u.email_verified FROM public.users u WHERE u.id = p_user_id
$$;

REVOKE ALL ON FUNCTION system_get_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_get_user(uuid) TO tt_system;
