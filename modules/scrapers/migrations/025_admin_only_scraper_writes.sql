-- ==========================================================================
-- 025: only admins may create, change or start scrapers
-- ==========================================================================
-- 001 gave every signed-in user full write access to the three scraper
-- tables:
--
--   CREATE POLICY "auth_all_scrapers" ON public.scrapers
--     FOR ALL TO authenticated USING (true) WITH CHECK (true);
--
-- and the same on scrapers_jobs and scrapers_job_logs. Portal members sign in
-- through the same Supabase project as admins, so any of them could insert a
-- scraper with an arbitrary URL for the worker's browser to load, or point an
-- existing scraper somewhere else. scrapers_create_job() is SECURITY DEFINER
-- and granted to authenticated (022), so any of them could also queue a run
-- of any scraper, enabled or not.
--
-- This migration:
--
-- 1. Replaces each auth_all_* policy with two policies: signed-in users keep
--    the read access they had, and writes require public.is_admin()
--    (super_admin, admin or editor, active).
-- 2. Makes scrapers_create_job() refuse callers that are neither an admin nor
--    service_role. Its ACL is unchanged: CREATE OR REPLACE with the same
--    signature keeps the grants from 022.
-- 3. Closes the other two SECURITY DEFINER job RPCs, which anyone could call:
--    scrapers_update_job() gets the same check, and scrapers_insert_job_log()
--    becomes service_role only.
--
-- Unchanged, and deliberately out of scope here:
-- - anon_read_* (anonymous SELECT on all three tables).
-- - The worker, scheduler, API routes and auto-discovery scrapers. They use
--   the service-role key, which bypasses RLS, and pass the function check.
-- ==========================================================================

-- --------------------------------------------------------------------------
-- 1. Table policies
-- --------------------------------------------------------------------------
DROP POLICY IF EXISTS "auth_all_scrapers" ON public.scrapers;
DROP POLICY IF EXISTS "auth_read_scrapers" ON public.scrapers;
DROP POLICY IF EXISTS "admin_write_scrapers" ON public.scrapers;
CREATE POLICY "auth_read_scrapers" ON public.scrapers
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "admin_write_scrapers" ON public.scrapers
  FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "auth_all_scrapers_jobs" ON public.scrapers_jobs;
DROP POLICY IF EXISTS "auth_read_scrapers_jobs" ON public.scrapers_jobs;
DROP POLICY IF EXISTS "admin_write_scrapers_jobs" ON public.scrapers_jobs;
CREATE POLICY "auth_read_scrapers_jobs" ON public.scrapers_jobs
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "admin_write_scrapers_jobs" ON public.scrapers_jobs
  FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "auth_all_scrapers_job_logs" ON public.scrapers_job_logs;
DROP POLICY IF EXISTS "auth_read_scrapers_job_logs" ON public.scrapers_job_logs;
DROP POLICY IF EXISTS "admin_write_scrapers_job_logs" ON public.scrapers_job_logs;
CREATE POLICY "auth_read_scrapers_job_logs" ON public.scrapers_job_logs
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "admin_write_scrapers_job_logs" ON public.scrapers_job_logs
  FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

-- --------------------------------------------------------------------------
-- 2. scrapers_create_job: admins and service_role only
-- --------------------------------------------------------------------------
-- Inside a SECURITY DEFINER function current_user is the owner, so the caller
-- is identified the way 00020_module_system_v1_1 does it: the `role` setting
-- PostgREST sets for the request, or the role claim of the request's JWT.
CREATE OR REPLACE FUNCTION public.scrapers_create_job(
    scraper_ids integer[],
    created_by_user text DEFAULT 'scheduler',
    p_metadata jsonb DEFAULT NULL
) RETURNS TABLE(job_id integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT (
        current_setting('role', true) = 'service_role'
        OR coalesce(
            nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
            ''
        ) = 'service_role'
        OR public.is_admin()
    ) THEN
        RAISE EXCEPTION 'Admin access required to create scraper jobs'
            USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    INSERT INTO public.scrapers_jobs (scraper_id, status, created_by, metadata)
    SELECT unnest(scraper_ids), 'pending', created_by_user, p_metadata
    RETURNING id AS job_id;
END;
$$;

-- Restated so this file is correct on its own, same as 022.
REVOKE ALL ON FUNCTION public.scrapers_create_job(integer[], text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.scrapers_create_job(integer[], text, jsonb) TO authenticated, service_role;

-- --------------------------------------------------------------------------
-- 3. The other two SECURITY DEFINER job RPCs
-- --------------------------------------------------------------------------
-- Neither was ever revoked from PUBLIC, so anyone, signed in or not, could
-- call them through PostgREST and get around the policies above:
-- scrapers_update_job rewrites any job's status and error text, and the
-- last_run / last_error / total_items_scraped columns of its scraper;
-- scrapers_insert_job_log writes rows into scrapers_job_logs.
--
-- scrapers_update_job is called by the worker and scheduler (service_role)
-- and by the admin UI (signed-in admin), so it gets the same check as
-- scrapers_create_job. Body otherwise identical to 019.
CREATE OR REPLACE FUNCTION public.scrapers_update_job(
    job_id integer,
    new_status text,
    items_found_count integer DEFAULT NULL,
    items_processed_count integer DEFAULT NULL,
    items_skipped_count integer DEFAULT NULL,
    items_failed_count integer DEFAULT NULL,
    error_msg text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (
      current_setting('role', true) = 'service_role'
      OR coalesce(
          nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
          ''
      ) = 'service_role'
      OR public.is_admin()
  ) THEN
      RAISE EXCEPTION 'Admin access required to update scraper jobs'
          USING ERRCODE = '42501';
  END IF;

  UPDATE public.scrapers_jobs
  SET
    status = new_status,
    -- Stamp started_at the first time a job transitions into a running
    -- state. Guard with COALESCE-IS-NULL so re-tries via stalled-job
    -- recovery don't shift the run-start under us.
    started_at = CASE
      WHEN new_status = 'running' AND started_at IS NULL THEN NOW()
      ELSE started_at
    END,
    completed_at = CASE
      WHEN new_status IN ('completed', 'failed', 'cancelled') THEN NOW()
      ELSE completed_at
    END,
    items_found = COALESCE(items_found_count, items_found),
    items_processed = COALESCE(items_processed_count, items_processed),
    items_skipped = COALESCE(items_skipped_count, items_skipped),
    items_failed = COALESCE(items_failed_count, items_failed),
    error_message = COALESCE(error_msg, error_message)
  WHERE id = scrapers_update_job.job_id;

  IF new_status IN ('completed', 'failed') THEN
    UPDATE public.scrapers s
    SET
      last_run = NOW(),
      last_success = CASE WHEN new_status = 'completed' THEN NOW() ELSE s.last_success END,
      last_error = CASE WHEN new_status = 'failed' THEN error_msg ELSE s.last_error END,
      total_items_scraped = s.total_items_scraped + COALESCE(items_processed_count, 0)
    FROM public.scrapers_jobs j
    WHERE s.id = j.scraper_id AND j.id = scrapers_update_job.job_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.scrapers_update_job(integer, text, integer, integer, integer, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.scrapers_update_job(integer, text, integer, integer, integer, integer, text) TO authenticated, service_role;

-- scrapers_insert_job_log is only called by the worker, with the service-role
-- key. Like its siblings it checks the caller in the body as well as through
-- its grants: a later DROP + CREATE resets the grants to Supabase's defaults,
-- which include anon and authenticated (see 022), and the check still refuses
-- them. 001 also left it without a search_path. Body otherwise identical to 001.
CREATE OR REPLACE FUNCTION public.scrapers_insert_job_log(
    p_job_id integer,
    p_log_type text DEFAULT 'log',
    p_log_level text DEFAULT 'info',
    p_message text DEFAULT '',
    p_metadata jsonb DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    new_id bigint;
BEGIN
    IF NOT (
        current_setting('role', true) = 'service_role'
        OR coalesce(
            nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
            ''
        ) = 'service_role'
    ) THEN
        RAISE EXCEPTION 'Service role required to write scraper job logs'
            USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.scrapers_job_logs (job_id, log_type, log_level, message, metadata)
    VALUES (p_job_id, p_log_type, p_log_level, p_message, p_metadata)
    RETURNING id INTO new_id;

    RETURN new_id;
END;
$$;

REVOKE ALL ON FUNCTION public.scrapers_insert_job_log(integer, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scrapers_insert_job_log(integer, text, text, text, jsonb) TO service_role;
