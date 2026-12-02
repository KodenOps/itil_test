import { NextResponse } from "next/server";
import { getViewer } from "@/lib/supabase/profile";
import { listEnrollments } from "@/lib/content/courses";
import { withApiLogging } from "@/lib/logging/request";

export const dynamic = "force-dynamic";

const NO_STORE = {
  "Cache-Control": "no-store, max-age=0",
} as const;

/**
 * Hydrates the global client store (session, role label, enrolments).
 */
async function handleGet() {
  const viewer = await getViewer();

  if (!viewer) {
    return NextResponse.json(
      {
        configured: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
        user: null,
        profile: null,
        enrollments: [],
      },
      { headers: NO_STORE },
    );
  }

  const enrollments = await listEnrollments();

  return NextResponse.json(
    {
      configured: true,
      user: { id: viewer.userId, email: viewer.email },
      profile: viewer.profile,
      enrollments,
    },
    { headers: NO_STORE },
  );
}

export const GET = withApiLogging("api.me.get", handleGet);
