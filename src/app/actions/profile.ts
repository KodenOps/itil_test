"use server";

import { revalidatePath } from "next/cache";
import { getViewer } from "@/lib/supabase/profile";
import { runLoggedAction } from "@/lib/logging/action";
import { logger } from "@/lib/logging/logger";

export type ProfileActionResult = { ok: boolean; message?: string };

export async function updateDisplayName(
  formData: FormData,
): Promise<ProfileActionResult> {
  return runLoggedAction("profile.update_display_name", {}, () =>
    updateDisplayNameImpl(formData),
  );
}

async function updateDisplayNameImpl(
  formData: FormData,
): Promise<ProfileActionResult> {
  const viewer = await getViewer();

  if (!viewer) {
    return { ok: false, message: "You are not signed in." };
  }

  const fullName = String(formData.get("fullName") ?? "")
    .trim()
    .slice(0, 80);

  if (!fullName) {
    return { ok: false, message: "Please enter a name." };
  }

  const { error } = await viewer.supabase
    .from("profiles")
    .update({ full_name: fullName })
    .eq("id", viewer.userId);

  if (error) {
    logger.exception("profile.update_failed", error, {
      "event.outcome": "failure",
      "error.code": error.code,
    });
    return { ok: false, message: "Could not save your name. Try again." };
  }

  logger.info("profile.updated", {
    "event.action": "profile.updated",
    "event.outcome": "success",
    "user.name": fullName,
  });

  revalidatePath("/profile");
  revalidatePath("/admin");

  return { ok: true };
}
