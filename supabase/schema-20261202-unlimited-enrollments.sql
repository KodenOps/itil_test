-- ═══════════════════════════════════════════════════════════════════════
--  CertifyHub — lift the two-course enrollment limit
-- ═══════════════════════════════════════════════════════════════════════
--  Learners can now prepare for as many exam tracks as they like. Older
--  databases rejected a third active enrollment with a trigger, so this
--  migration removes every such trigger on public.course_enrollments.
--
--  It works even when the trigger has a different name than the ones this
--  repository used, because it inspects the trigger's function instead of
--  trusting a name. Safe to re-run.
-- ═══════════════════════════════════════════════════════════════════════

-- 1. Drop every user-defined trigger on course_enrollments whose function
--    looks like an enrollment cap (name or body mentions a limit / "two
--    courses" / ENROLLMENT_LIMIT_REACHED).
do $$
declare
  trg record;
begin
  for trg in
    select t.tgname
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid
    where n.nspname = 'public'
      and c.relname = 'course_enrollments'
      and not t.tgisinternal
      and (
        p.proname ilike '%enroll%limit%'
        or p.proname ilike '%limit%enroll%'
        or p.proname ilike '%enrollment_limit%'
        or pg_get_functiondef(p.oid) ilike '%ENROLLMENT_LIMIT_REACHED%'
        or pg_get_functiondef(p.oid) ilike '%two course%'
        or pg_get_functiondef(p.oid) ilike '%two-course%'
      )
  loop
    execute format(
      'drop trigger if exists %I on public.course_enrollments',
      trg.tgname
    );
    raise notice 'dropped enrollment-limit trigger %', trg.tgname;
  end loop;
end;
$$;

-- 2. Drop the trigger names this repository shipped, in case their function
--    body is not readable by the current role.
drop trigger if exists course_enrollments_limit_insert
  on public.course_enrollments;

drop trigger if exists course_enrollments_limit_update
  on public.course_enrollments;

-- 3. Drop any leftover helper function with "enroll" and "limit" in its name.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname ilike '%enroll%limit%'
  loop
    execute format('drop function if exists %s', fn.sig);
    raise notice 'dropped enrollment-limit function %', fn.sig;
  end loop;
end;
$$;

drop function if exists public.enforce_enrollment_limit();

-- ── Verify ──────────────────────────────────────────────────────────────
-- After running this, list what remains on the table:
--
--   select t.tgname, p.proname
--   from pg_trigger t
--   join pg_class c on c.oid = t.tgrelid
--   join pg_namespace n on n.oid = c.relnamespace
--   join pg_proc p on p.oid = t.tgfoid
--   where n.nspname = 'public'
--     and c.relname = 'course_enrollments'
--     and not t.tgisinternal;
--
-- Only non-limit triggers (for example an updated_at helper) should appear.
