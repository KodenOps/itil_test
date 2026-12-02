/**
 * Redaction for the application log stream.
 *
 * Logs are shipped to Elastic for observability, so they are rich on purpose:
 * user ids, emails and other request context are kept. What must never leave
 * the process is authentication material — passwords, OTPs, API keys, tokens,
 * cookies, sessions and database credentials.
 *
 * Every value that reaches the logger passes through here, including error
 * messages and stacks (a failed connection string can carry a password).
 */

export const REDACTED = "[REDACTED]";

const MAX_STRING_LENGTH = 2_000;
const MAX_DEPTH = 6;
const MAX_KEYS = 60;
const MAX_ARRAY_LENGTH = 30;

/**
 * Keys whose values are replaced wholesale. Deliberately broad: a new field
 * called `resetToken` or `serviceRoleKey` is redacted without a code change.
 */
const SENSITIVE_KEY_PATTERN =
  /pass(word|wd|phrase)?|secret|token|authorization|cookie|session|api[-_]?key|apikey|private[-_]?key|client[-_]?secret|access[-_]?key|refresh[-_]?token|otp|credential|signature|service[-_]?role|database[-_]?url|connection[-_]?string/i;

/** Secrets that can appear inside otherwise harmless strings. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // JWTs (Supabase access tokens, session tokens)
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, "[REDACTED_JWT]"],
  // Authorization headers embedded in a message
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  // Common provider key shapes
  [/\bsk-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_KEY]"],
  [/\bre_[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_KEY]"],
  [/\bsbp_[A-Za-z0-9]{10,}\b/g, "[REDACTED_KEY]"],
  [/\bsb_secret_[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_KEY]"],
  // Credentials in URLs / query strings
  [
    /([?&](?:password|passwd|token|access_token|refresh_token|api_key|apikey|secret)=)[^&#\s]+/gi,
    "$1[REDACTED]",
  ],
  // key=value / key: value pairs in free text
  [
    /((?:password|passwd|secret|token|api[-_]?key)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    "$1[REDACTED]",
  ],
];

function truncate(value: string, max = MAX_STRING_LENGTH): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…[truncated ${value.length - max} chars]`;
}

/** Removes secret-shaped substrings from free text, then truncates it. */
export function redactString(value: string): string {
  let output = value;

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }

  return truncate(output);
}

/** JSON.stringify that survives BigInt, cycles and throwing getters. */
export function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();

  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return item.toString();
      if (typeof item === "function") return "[Function]";
      if (typeof item === "symbol") return item.toString();
      if (item && typeof item === "object") {
        if (seen.has(item as object)) return "[Circular]";
        seen.add(item as object);
      }
      return item;
    });

    return json ?? String(value);
  } catch {
    try {
      return String(value);
    } catch {
      return "[unserializable]";
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * Deep-copies a value for logging, redacting sensitive keys and trimming
 * anything too large to be useful in an index.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return "[skipped]";

  if (value instanceof Date) return value.toISOString();

  if (value instanceof Error) {
    return {
      type: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
      code: (value as { code?: unknown }).code,
    };
  }

  if (depth >= MAX_DEPTH) return "[max depth reached]";

  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_LENGTH)
      .map((item) => redactValue(item, depth + 1));

    if (value.length > MAX_ARRAY_LENGTH) {
      items.push(`[${value.length - MAX_ARRAY_LENGTH} more items]`);
    }

    return items;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const output: Record<string, unknown> = {};

    for (const [key, item] of entries.slice(0, MAX_KEYS)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = REDACTED;
        continue;
      }

      output[key] = redactValue(item, depth + 1);
    }

    if (entries.length > MAX_KEYS) {
      output.__truncated__ = `${entries.length - MAX_KEYS} keys omitted`;
    }

    return output;
  }

  return redactString(String(value));
}

/**
 * Headers are logged from an allow-list, never by copying the request. This
 * keeps `authorization`, `cookie` and `set-cookie` out of the stream even if
 * the caller passes them in.
 */
const HEADER_ALLOWLIST = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-length",
  "content-type",
  "host",
  "origin",
  "referer",
  "sec-ch-ua",
  "sec-fetch-mode",
  "sec-fetch-site",
  "user-agent",
  "x-forwarded-for",
  "x-real-ip",
  "x-request-id",
]);

export function redactHeaders(
  headers:
    | Headers
    | Record<string, string | string[] | null | undefined>
    | undefined,
): Record<string, string> {
  const output: Record<string, string> = {};
  if (!headers) return output;

  const entries: Array<[string, string]> =
    headers instanceof Headers
      ? Array.from(headers.entries())
      : Object.entries(headers).flatMap(([key, value]) => {
          if (value === null || value === undefined) return [];
          return [[key, Array.isArray(value) ? value.join(", ") : value]] as Array<
            [string, string]
          >;
        });

  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.toLowerCase();
    if (!HEADER_ALLOWLIST.has(key)) continue;
    output[key] = redactString(rawValue);
  }

  return output;
}

/** Query parameters as a redacted object (sensitive values masked). */
export function redactQuery(url: URL): Record<string, string> {
  const output: Record<string, string> = {};

  for (const [key, value] of url.searchParams) {
    output[key] = SENSITIVE_KEY_PATTERN.test(key)
      ? REDACTED
      : redactString(value);
  }

  return output;
}

/** A URL path with any secret-looking segments masked. Used for logs only. */
export function redactPath(path: string): string {
  return redactString(path);
}
