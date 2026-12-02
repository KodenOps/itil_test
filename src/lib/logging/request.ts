import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { clientKey } from "@/lib/security/request";
import { runWithLogContext, type LogContext } from "./context";
import { logger, type LogFields } from "./logger";
import {
  redactQuery,
  redactString,
  redactValue,
} from "./redact";

/**
 * Route-handler instrumentation: one `http.request` line when the handler is
 * entered (method, path, query, client, user agent, redacted body) and one
 * `http.response` line when it returns (status, duration, size, outcome).
 *
 * Usage — rename the implementation and export the wrapped handler:
 *
 *   async function handleGet(request: Request) { ... }
 *   export const GET = withApiLogging("api.progress.get", handleGet);
 */

// Route handlers receive a NextRequest; typing the wrapper that way also
// accepts handlers declared with the narrower `Request` parameter.
export type RouteHandler<Context = unknown> = (
  request: NextRequest,
  context: Context,
) => Response | Promise<Response>;

const MAX_LOGGED_BODY_BYTES = 16_384;

/** Only logs bodies that are small and textual; never multipart or streams. */
async function captureBody(request: Request): Promise<unknown> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return undefined;

  const contentType = request.headers.get("content-type") ?? "";
  const declaredLength = Number(request.headers.get("content-length") ?? "0");

  if (Number.isFinite(declaredLength) && declaredLength > MAX_LOGGED_BODY_BYTES) {
    return `[body omitted: ${declaredLength} bytes]`;
  }

  const textual =
    /application\/(json|ld\+json)|[+/]json|application\/x-www-form-urlencoded|text\/plain/i.test(
      contentType,
    );

  if (!textual) {
    return contentType
      ? `[body omitted: ${contentType.split(";")[0] ?? contentType}]`
      : "[body omitted: no content-type]";
  }

  try {
    const text = await request.clone().text();
    if (!text) return undefined;
    if (text.length > MAX_LOGGED_BODY_BYTES) {
      return `${redactString(text.slice(0, MAX_LOGGED_BODY_BYTES))}…[truncated]`;
    }

    if (/json/i.test(contentType)) {
      try {
        return redactValue(JSON.parse(text));
      } catch {
        return redactString(text);
      }
    }

    return redactString(text);
  } catch {
    return "[body unavailable]";
  }
}

function requestIdOf(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

function startedAtOf(request: Request): number {
  const header = Number(request.headers.get("x-request-start") ?? "");
  return Number.isFinite(header) && header > 0 ? header : Date.now();
}

export function withApiLogging<Context = unknown>(
  route: string,
  handler: RouteHandler<Context>,
): RouteHandler<Context> {
  return async (request, context) => {
    const url = new URL(request.url);
    const requestId = requestIdOf(request);
    const startedAt = startedAtOf(request);

    const logContext: LogContext = {
      requestId,
      method: request.method.toUpperCase(),
      path: url.pathname,
      route,
      ip: clientKey(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
      referer: request.headers.get("referer") ?? undefined,
    };

    return runWithLogContext(logContext, async () => {
      const body = await captureBody(request);

      logger.debug("http.request", {
        "url.query": redactQuery(url),
        "http.request.body": body,
        "http.request.headers": request.headers.get("content-type")
          ? { "content-type": request.headers.get("content-type") }
          : undefined,
        "event.category": "web",
        "event.type": "start",
      });

      let response: Response;

      try {
        response = await handler(request, context);
      } catch (error) {
        logger.exception("http.response", error, {
          "event.category": "web",
          "event.outcome": "failure",
          "event.duration_ms": Math.max(0, Date.now() - startedAt),
          "http.response.status_code": 500,
          "http.route": route,
          "error.handled": false,
        });

        throw error;
      }

      const status = response.status;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
      const contentLength = Number(response.headers.get("content-length") ?? "0");

      const fields: LogFields = {
        "event.category": "web",
        "event.outcome": status < 400 ? "success" : "failure",
        "event.duration_ms": durationMs,
        "http.response.status_code": status,
        "http.response.mime_type":
          response.headers.get("content-type") ?? undefined,
        "http.response.body.bytes": Number.isFinite(contentLength)
          ? contentLength
          : undefined,
        "http.route": route,
        "url.query": redactQuery(url),
      };

      logger[level]("http.response", fields);

      try {
        response.headers.set("x-request-id", requestId);
      } catch {
        /* immutable headers (for example a proxied response) */
      }

      return response;
    });
  };
}

/** Logs a middleware-level entry/exit line without wrapping a handler. */
export function logMiddlewareRequest(
  request: NextRequest,
  requestId: string,
  startedAt: number,
  extra: LogFields = {},
): void {
  const url = request.nextUrl;

  runWithLogContext(
    {
      requestId,
      method: request.method.toUpperCase(),
      path: url.pathname,
      route: "middleware",
      ip: clientKey(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
      referer: request.headers.get("referer") ?? undefined,
    },
    () => {
      logger.info("http.request", {
        "event.category": "web",
        "event.type": "start",
        "url.query": redactQuery(url),
        "http.route": "middleware",
        "event.duration_ms": Math.max(0, Date.now() - startedAt),
        ...extra,
      });
    },
  );
}
