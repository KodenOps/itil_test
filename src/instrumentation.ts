/**
 * Next.js instrumentation hook.
 *
 * - `register()` runs once per server runtime; the Node branch loads the
 *   logger so the startup line and the file sink are ready before traffic.
 * - `onRequestError()` is called for every unhandled error in a page render,
 *   route handler or server action, which is what makes crashes visible in
 *   the log stream.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./instrumentation-node");
  }
}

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

export async function onRequestError(
  error: unknown,
  request: ErrorRequest,
  context: ErrorContext,
): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  try {
    const { logRequestError } = await import("./lib/logging/instrumentation");
    logRequestError(error, request, context);
  } catch {
    // Logging must never mask the original error.
  }
}
