"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getViewer } from "@/lib/supabase/profile";
import { safeRedirectPath } from "@/lib/security/redirect";
import { runLoggedAction } from "@/lib/logging/action";
import { logger } from "@/lib/logging/logger";

export type EnrollmentActionResult = {
  ok: boolean;
  code?:
    | "NOT_AUTHENTICATED"
    | "ALREADY_ENROLLED"
    | "NOT_FOUND"
    | "LIMIT_STILL_ENFORCED"
    | "UNKNOWN";
  message?: string;
};

type DbError = {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
};

/**
 * The two-course cap is gone from this codebase, but a database that has not
 * run `supabase/schema-20261202-unlimited-enrollments.sql` still fires the old
 * `enforce_enrollment_limit` trigger. Recognise it so the learner sees the
 * real cause instead of a generic "try again", and so the log names it.
 */
function isLegacyEnrollmentLimit(error: DbError): boolean {
  const haystack = `${error.message ?? ""} ${error.details ?? ""} ${error.hint ?? ""}`;

  if (
    /enrollment[_ ]?limit|limit[_ ]?reached|enforce_enrollment|ENROLLMENT_LIMIT/i.test(
      haystack,
    )
  ) {
    return true;
  }

  // A previous trigger version may have raised its own wording (for example
  // "You can only enrol in two courses"), so recognise a cap statement that
  // clearly talks about enrollments rather than relying on one exact string.
  const mentionsEnrollment = /enrol|course|seat|track/i.test(haystack);
  const mentionsCap =
    /(?:limit|maximum|max(?:imum)? of|at most|only (?:two|2)|more than (?:two|2))/i.test(
      haystack,
    );

  return mentionsEnrollment && mentionsCap;
}

const LIMIT_MESSAGE =
  "Your database still enforces the old two-course limit. Run supabase/schema-20261202-unlimited-enrollments.sql in the Supabase SQL editor (it removes the trigger whatever it is called), then try again.";

export async function enrollInCourse(
  courseId: string,
): Promise<EnrollmentActionResult> {
  return runLoggedAction("enrollment.create", { courseId }, () =>
    enrollInCourseImpl(courseId),
  );
}

async function enrollInCourseImpl(
  courseId: string,
): Promise<EnrollmentActionResult> {
  const viewer = await getViewer();

  if (!viewer) {
    return {
      ok: false,
      code: "NOT_AUTHENTICATED",
      message: "Sign in to enroll in a course.",
    };
  }

  const { data: course } = await viewer.supabase
    .from("courses")
    .select("id, slug, title")
    .eq("id", courseId)
    .maybeSingle<{ id: string; slug: string; title: string }>();

  if (!course) {
    return { ok: false, code: "NOT_FOUND", message: "Course not found." };
  }

  const { error } = await viewer.supabase.from("course_enrollments").insert({
    user_id: viewer.userId,
    course_id: courseId,
  });

  if (error) {
    if (error.code === "23505") {
      return {
        ok: false,
        code: "ALREADY_ENROLLED",
        message: "You are already enrolled in this course.",
      };
    }

    if (isLegacyEnrollmentLimit(error)) {
      logger.warn("enrollment.rejected", {
        "event.action": "enrollment.limit_still_enforced",
        "event.outcome": "failure",
        "error.type": "LegacyEnrollmentLimit",
        "error.code": error.code,
        "error.message": error.message,
        "error.details": error.details,
        "error.hint": error.hint,
        courseId,
        courseSlug: course.slug,
        "db.migration_required": "supabase/schema-20261202-unlimited-enrollments.sql",
      });

      return {
        ok: false,
        code: "LIMIT_STILL_ENFORCED",
        message: LIMIT_MESSAGE,
      };
    }

    logger.exception("enrollment.failed", error, {
      "event.outcome": "failure",
      "error.code": error.code,
      "error.details": error.details,
      "error.hint": error.hint,
      courseId,
      courseSlug: course.slug,
    });

    // Surface the database's own words so a different blocker (RLS, a check
    // constraint, a renamed trigger) cannot hide behind a generic message.
    const detail = [error.code, error.message]
      .filter((part): part is string => Boolean(part))
      .join(" ")
      .replace(/\s+/g, " ")
      .slice(0, 240);

    return {
      ok: false,
      code: "UNKNOWN",
      message: detail
        ? `We could not enroll you right now. Database said: ${detail}`
        : "We could not enroll you right now. Please try again.",
    };
  }

  await viewer.supabase.from("activity_events").insert({
    user_id: viewer.userId,
    event_type: "enrollment",
    course_slug: course.slug,
    summary: `Enrolled in ${course.title}`,
    metadata: { courseId },
  });

  logger.info("enrollment.created", {
    "event.action": "enrollment.created",
    "event.outcome": "success",
    courseId,
    courseSlug: course.slug,
    courseTitle: course.title,
  });

  revalidatePath("/");
  revalidatePath("/profile");
  revalidatePath("/admin");

  return { ok: true };
}

export async function resetCourseProgress(
  courseId: string,
): Promise<EnrollmentActionResult> {
  return runLoggedAction("enrollment.progress_reset", { courseId }, () =>
    resetCourseProgressImpl(courseId),
  );
}

async function resetCourseProgressImpl(
  courseId: string,
): Promise<EnrollmentActionResult> {
  const viewer = await getViewer();

  if (!viewer) {
    return { ok: false, code: "NOT_AUTHENTICATED", message: "Sign in first." };
  }

  const { data: enrollment } = await viewer.supabase
    .from("course_enrollments")
    .select("id, status, courses!inner(slug, title)")
    .eq("user_id", viewer.userId)
    .eq("course_id", courseId)
    .maybeSingle<{
      id: string;
      status: string;
      courses: { slug: string; title: string } | null;
    }>();

  if (!enrollment) {
    return { ok: false, code: "NOT_FOUND", message: "Course not found." };
  }

  const courseSlug = enrollment.courses?.slug ?? "";

  if (courseSlug) {
    await viewer.supabase
      .from("course_recap_completions")
      .delete()
      .eq("user_id", viewer.userId)
      .eq("course_slug", courseSlug);
  }

  const { error } = await viewer.supabase
    .from("course_enrollments")
    .update({
      progress: 0,
      status: "active",
      completed_at: null,
      progress_reset_at: new Date().toISOString(),
    })
    .eq("id", enrollment.id);

  if (error) {
    logger.exception("progress.reset_failed", error, {
      "event.outcome": "failure",
      courseId,
      courseSlug: courseSlug || undefined,
    });
    return {
      ok: false,
      code: "UNKNOWN",
      message: "Could not reset your progress. Please try again.",
    };
  }

  await viewer.supabase.from("activity_events").insert({
    user_id: viewer.userId,
    event_type: "progress_reset",
    course_slug: courseSlug || null,
    summary: `Reset progress on ${enrollment.courses?.title ?? "a track"}`,
    metadata: { courseId },
  });

  logger.info("progress.reset", {
    "event.action": "progress.reset",
    "event.outcome": "success",
    courseId,
    courseSlug: courseSlug || undefined,
  });

  revalidatePath("/profile");
  revalidatePath("/");

  return { ok: true };
}

export async function leaveCourse(
  courseId: string,
): Promise<EnrollmentActionResult> {
  return runLoggedAction("enrollment.leave", { courseId }, () =>
    leaveCourseImpl(courseId),
  );
}

async function leaveCourseImpl(
  courseId: string,
): Promise<EnrollmentActionResult> {
  const viewer = await getViewer();

  if (!viewer) {
    return { ok: false, code: "NOT_AUTHENTICATED" };
  }

  const { data: course } = await viewer.supabase
    .from("courses")
    .select("slug, title")
    .eq("id", courseId)
    .maybeSingle<{ slug: string; title: string }>();

  const { error } = await viewer.supabase
    .from("course_enrollments")
    .delete()
    .eq("user_id", viewer.userId)
    .eq("course_id", courseId);

  if (error) {
    logger.exception("enrollment.leave_failed", error, {
      "event.outcome": "failure",
      courseId,
      courseSlug: course?.slug,
    });
    return { ok: false, code: "UNKNOWN", message: "Could not leave the course." };
  }

  if (course) {
    await viewer.supabase.from("activity_events").insert({
      user_id: viewer.userId,
      event_type: "unenrollment",
      course_slug: course.slug,
      summary: `Left ${course.title}`,
      metadata: { courseId },
    });
  }

  logger.info("enrollment.left", {
    "event.action": "enrollment.left",
    "event.outcome": "success",
    courseId,
    courseSlug: course?.slug,
    courseTitle: course?.title,
  });

  revalidatePath("/");
  revalidatePath("/profile");
  revalidatePath("/admin");

  return { ok: true };
}

/**
 * Form action used by the server-rendered enrollment gate on assessment
 * routes: enroll, then continue to the page the learner asked for.
 */
export async function enrollFromGate(formData: FormData): Promise<void> {
  const courseId = String(formData.get("courseId") ?? "");
  // The hidden field is user-controlled; never redirect off-site with it.
  const next = safeRedirectPath(formData.get("next"), "/");

  await enrollInCourse(courseId);

  redirect(next);
}
