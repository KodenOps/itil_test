import { randomUUID } from "node:crypto";
import { runWithLogContext } from "./context";
import { logger, type LogFields } from "./logger";

type ErrorRequest = {
  path?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
};

type ErrorContext = {
  routerKind?: string;
  routePath?: string;
  routeType?: string;
};

function requestIdOf(
  requestHeaders: ErrorRequest["headers"],
): string | undefined {
  const value = requestHeaders?.["x-request-id"];
  if (Array.isArray(value)) return value[0]?.trim();
  return value?.trim();
}

/**
 * Called from `onRequestError` in instrumentation.ts. This is the crash
 * record: it carries the framework's route path, router kind and the full,
 * redacted stack, so a 500 can be traced even when the handler's own log line
 * never got written.
 */
export function logRequestError(
  error: unknown,
  request: ErrorRequest,
  context: ErrorContext,
): void {
  const requestId = requestIdOf(request.headers) ?? randomUUID();

  runWithLogContext(
    {
      requestId,
      method: request.method?.toUpperCase(),
      path: request.path,
      route: context.routePath,
    },
    () => {
      const fields: LogFields = {
        "event.category": "web",
        "event.action": "request.error",
        "event.outcome": "failure",
        "http.response.status_code": 500,
        "http.request.method": request.method?.toUpperCase(),
        "url.path": request.path,
        "http.route": context.routePath,
        "service.router_kind": context.routerKind,
        "service.route_type": context.routeType,
        "error.handled": false,
      };

      logger.exception("request.error", error, fields);
    },
  );
}
