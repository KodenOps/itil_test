import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Request-scoped logging context.
 *
 * The logger reads this on every emit, so anything set here (request id,
 * route, verified user) is stamped onto every line written while the request
 * is in flight — including lines emitted deep inside a Supabase helper.
 *
 * `node:async_hooks` is Node-only. This module is imported exclusively from
 * server code (route handlers, server actions, server components); nothing
 * that ships to the browser imports it.
 */
export type LogContext = {
  requestId?: string;
  method?: string;
  path?: string;
  route?: string;
  action?: string;
  ip?: string;
  userAgent?: string;
  referer?: string;
  userId?: string;
  userEmail?: string | null;
  userRole?: string;
};

const storage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(context: LogContext, run: () => T): T {
  return storage.run(context, run);
}

export function getLogContext(): LogContext {
  return storage.getStore() ?? {};
}

/**
 * Adds fields to the current request's context. A no-op outside a logging
 * context (for example a page render that was not wrapped).
 */
export function mergeLogContext(patch: LogContext): void {
  const store = storage.getStore();
  if (!store) return;
  Object.assign(store, patch);
}

/**
 * Called by `getViewer()` once the session is verified. The password, token
 * and cookie are never touched here — only identity fields.
 */
export function setLogUser(user: {
  userId?: string;
  email?: string | null;
  role?: string;
}): void {
  mergeLogContext({
    userId: user.userId,
    userEmail: user.email ?? undefined,
    userRole: user.role,
  });
}
