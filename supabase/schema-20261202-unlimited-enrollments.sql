-- ═══════════════════════════════════════════════════════════════════════
--  CertifyHub — lift the two-course enrollment limit
-- ═══════════════════════════════════════════════════════════════════════
--  Learners can now prepare for as many exam tracks as they like. The old
--  trigger rejected a third active enrollment with ENROLLMENT_LIMIT_REACHED,
--  so drop the trigger and its function. Safe to re-run.
-- ═══════════════════════════════════════════════════════════════════════

drop trigger if exists course_enrollments_limit_insert
  on public.course_enrollments;

drop trigger if exists course_enrollments_limit_update
  on public.course_enrollments;

drop function if exists public.enforce_enrollment_limit();
