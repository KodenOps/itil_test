import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";
import { runWithLogContext } from "@/lib/logging/context";
import { logger } from "@/lib/logging/logger";
import { redactPath, redactQuery } from "@/lib/logging/redact";
import { clientKey } from "@/lib/security/request";

// Node.js middleware (stable in Next 15.5) gives this file access to the
// filesystem, which is what lets the request log share the app's JSONL sink.
// NOTE: Next.js 16 renamed `middleware.ts` to `proxy.ts` (export `proxy`).

export async function middleware(request: NextRequest) {
  const requestId =
    request.headers.get("x-request-id")?.trim() || randomUUID();
  const startedAt = Date.now();

  const { response, claims } = await updateSession(request, {
    requestId,
    startedAt,
  });

  const path = redactPath(request.nextUrl.pathname);
  const status = response.status;
  const isRedirect = status >= 300 && status < 400;
  const durationMs = Math.max(0, Date.now() - startedAt);

  const userId = typeof claims?.sub === "string" ? claims.sub : undefined;
  const userEmail = typeof claims?.email === "string" ? claims.email : undefined;
  const userRole = typeof claims?.role === "string" ? claims.role : undefined;

  // API routes have their own wrapper, which also records the response
  // status and duration; logging them here would double-count.
  if (path.startsWith("/api/")) {
    response.headers.set("x-request-id", requestId);
    return response;
  }

  runWithLogContext(
    {
      requestId,
      method: request.method.toUpperCase(),
      path,
      route: "middleware",
      ip: clientKey(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
      referer: request.headers.get("referer") ?? undefined,
      userId,
      userEmail,
      userRole,
    },
    () => {
      if (isRedirect) {
        logger.info("http.response", {
          "event.category": "web",
          "event.type": "redirect",
          "event.outcome": "redirect",
          "event.duration_ms": durationMs,
          "http.response.status_code": status,
          "http.route": "middleware",
          "url.redirect": redactPath(
            response.headers.get("location") ?? "",
          ),
          "url.query": redactQuery(request.nextUrl),
        });
        return;
      }

      logger.info("http.request", {
        "event.category": "web",
        "event.type": "start",
        "event.duration_ms": durationMs,
        "http.route": "middleware",
        "url.query": redactQuery(request.nextUrl),
        "http.request.referrer": request.headers.get("referer") ?? undefined,
        "http.request.headers": {
          accept: request.headers.get("accept") ?? undefined,
          "content-type": request.headers.get("content-type") ?? undefined,
        },
      });
    },
  );

  response.headers.set("x-request-id", requestId);
  return response;
}

export const config = {
  runtime: "nodejs",
  matcher: [
    // Keep the service worker, manifests and static art out of the auth
    // round-trip: they're public files and must never be redirected.
    "/((?!_next/static|_next/image|favicon\\.ico|sw\\.js|manifest\\.webmanifest|offline\\.html|robots\\.txt|sitemap\\.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
