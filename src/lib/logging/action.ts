import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { clientKey } from "@/lib/security/request";
import { runWithLogContext } from "./context";
import { logger, type LogFields } from "./logger";

/**
 * Server-action instrumentation.
 *
 * Server actions are not route handlers, so they get their own wrapper: the
 * action name, a redacted summary of its input, its result and its duration
 * are written to the log. The request id comes from the middleware header so
 * an action line can be joined with the page request that triggered it.
 *
 * Actions cannot see the Request object in Next.js, so client ip and user
 * agent are read through `headers()`.
 */
function headerValue(store: Headers, name: string): string | undefined {
  return store.get(name)?.trim() || undefined;
}

function outcomeOf(result: unknown): "success" | "failure" {
  if (result && typeof result === "object" && "ok" in result) {
    return (result as { ok?: unknown }).ok ? "success" : "failure";
  }
  return "success";
}

export async function runLoggedAction<T>(
  action: string,
  fields: LogFields,
  run: () => Promise<T>,
): Promise<T> {
  let requestId: string = randomUUID();
  let method: string | undefined;
  let path: string | undefined;
  let ip: string | undefined;
  let userAgent: string | undefined;
  let referer: string | undefined;

  try {
    const store = await headers();
    requestId = headerValue(store, "x-request-id") ?? requestId;
    method = "POST";
    path = headerValue(store, "x-request-path");
    referer = headerValue(store, "referer");
    userAgent = headerValue(store, "user-agent");
    ip =
      headerValue(store, "x-forwarded-for")?.split(",")[0]?.trim() ??
      headerValue(store, "x-real-ip") ??
      clientKey(
        new Request("http://localhost", { headers: store as unknown as HeadersInit }),
      );
  } catch {
    /* headers() is unavailable outside a request (tests, scripts) */
  }

  return runWithLogContext(
    { requestId, method, path, action, ip, userAgent, referer },
    async () => {
      const startedAt = Date.now();

      logger.info("action.start", {
        "event.category": "process",
        "event.action": action,
        ...fields,
      });

      try {
        const result = await run();
        const outcome = outcomeOf(result);

        const level = outcome === "success" ? "info" : "warn";
        logger[level]("action.end", {
          "event.category": "process",
          "event.action": action,
          "event.outcome": outcome,
          "event.duration_ms": Math.max(0, Date.now() - startedAt),
          ...fields,
        });

        return result;
      } catch (error) {
        logger.exception("action.error", error, {
          "event.category": "process",
          "event.action": action,
          "event.outcome": "failure",
          "event.duration_ms": Math.max(0, Date.now() - startedAt),
          "error.handled": false,
          ...fields,
        });

        throw error;
      }
    },
  );
}
