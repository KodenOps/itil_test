import { appendFile, mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { getLogContext } from "./context";
import { redactString, redactValue, safeStringify } from "./redact";

/**
 * Application logger.
 *
 * Every line is one JSON object written to `logs/app-YYYY-MM-DD.jsonl`
 * (newline-delimited JSON), shaped with Elastic Common Schema field names so
 * Filebeat / Elastic Agent can ship the folder without a custom pipeline.
 *
 * Environment:
 *   LOG_DIR          directory for the JSONL files   (default ./logs)
 *   LOG_LEVEL        debug | info | warn | error     (default info)
 *   LOG_TO_FILE      0 disables the file sink        (default on)
 *   LOG_CONSOLE      0 disables stdout/stderr copy   (default on in dev only)
 *   LOG_SERVICE_NAME service.name field              (default certifyhub)
 *   LOG_DATASET      event.dataset field             (default certifyhub.app)
 *   APP_ENV          service.environment field       (default NODE_ENV)
 *   APP_VERSION      service.version field           (default package version)
 *
 * The file sink is best-effort: on a read-only filesystem (a serverless
 * runtime) it disables itself after one warning and the JSON keeps flowing to
 * stdout, which the platform can still ship.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export type Logger = {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** Log at error level with a normalized exception attached. */
  exception(event: string, error: unknown, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
};

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function envFlag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return fallback;
  return value !== "0" && value !== "false" && value !== "no" && value !== "off";
}

const MIN_LEVEL: LogLevel = (() => {
  const configured = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (configured === "debug" || configured === "warn" || configured === "error") {
    return configured;
  }
  return "info";
})();

const LOG_DIR = process.env.LOG_DIR?.trim() || join(process.cwd(), "logs");
const FILE_ENABLED = envFlag("LOG_TO_FILE", true);
const CONSOLE_ENABLED = envFlag("LOG_CONSOLE", process.env.NODE_ENV !== "production");
const SERVICE_NAME = process.env.LOG_SERVICE_NAME?.trim() || "certifyhub";
const SERVICE_ENV =
  process.env.APP_ENV?.trim() || process.env.NODE_ENV || "development";
const SERVICE_VERSION =
  process.env.APP_VERSION?.trim() ||
  process.env.npm_package_version?.trim() ||
  "0.1.0";
const EVENT_DATASET = process.env.LOG_DATASET?.trim() || "certifyhub.app";

const HOST_NAME = (() => {
  try {
    return hostname();
  } catch {
    return "unknown";
  }
})();

let fileSinkDisabled = !FILE_ENABLED;
let directoryReady: Promise<boolean> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function reportSinkProblem(error: unknown): void {
  // Never recurse into the logger here.
  try {
    process.stderr.write(
      `${safeStringify({
        "@timestamp": new Date().toISOString(),
        "log.level": "warn",
        message: "Log file sink disabled; JSON continues on stdout.",
        "service.name": SERVICE_NAME,
        "error.message": error instanceof Error ? error.message : String(error),
        "log.file.directory": LOG_DIR,
      })}\n`,
    );
  } catch {
    /* stderr unavailable — nothing else to do */
  }
}

function ensureDirectory(): Promise<boolean> {
  if (!directoryReady) {
    directoryReady = mkdir(LOG_DIR, { recursive: true })
      .then(() => true)
      .catch((error: unknown) => {
        fileSinkDisabled = true;
        reportSinkProblem(error);
        return false;
      });
  }

  return directoryReady;
}

function writeLine(line: string): void {
  if (fileSinkDisabled) return;

  const day = new Date().toISOString().slice(0, 10);
  const target = join(LOG_DIR, `app-${day}.jsonl`);

  // Serialize appends so lines from concurrent requests cannot interleave.
  writeQueue = writeQueue
    .then(async () => {
      if (fileSinkDisabled) return;
      if (!(await ensureDirectory())) return;

      try {
        await appendFile(target, `${line}\n`, "utf8");
      } catch (error) {
        fileSinkDisabled = true;
        reportSinkProblem(error);
      }
    })
    .catch(() => {
      /* the queue must never reject and lose later writes */
    });
}

/** Normalizes any thrown value into a flat, redacted object. */
export function serializeError(error: unknown): LogFields {
  if (error instanceof Error) {
    const extra = error as Error & {
      code?: unknown;
      details?: unknown;
      hint?: unknown;
      digest?: unknown;
    };

    return {
      type: error.name || "Error",
      message: redactString(error.message),
      stack: error.stack ? redactString(error.stack) : undefined,
      code: typeof extra.code === "string" ? extra.code : undefined,
      details: extra.details !== undefined ? redactValue(extra.details) : undefined,
      hint: extra.hint !== undefined ? redactValue(extra.hint) : undefined,
      digest: typeof extra.digest === "string" ? extra.digest : undefined,
    };
  }

  if (typeof error === "string") {
    return { type: "ThrownString", message: redactString(error) };
  }

  return {
    type: typeof error,
    message: redactString(safeStringify(error)),
  };
}

function emit(level: LogLevel, event: string, fields: LogFields = {}): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[MIN_LEVEL]) return;

  const context = getLogContext();

  const raw: LogFields = { ...fields };
  const rawMessage = typeof raw.message === "string" ? raw.message : undefined;
  delete raw.message;

  let errorPayload: LogFields | undefined;
  if ("error" in raw) {
    errorPayload = serializeError(raw.error);
    delete raw.error;
  }

  const redacted = redactValue(raw);
  const extras =
    redacted && typeof redacted === "object" && !Array.isArray(redacted)
      ? (redacted as LogFields)
      : { value: redacted };

  const record: LogFields = {
    ...extras,
    "@timestamp": new Date().toISOString(),
    "log.level": level,
    message: rawMessage !== undefined ? redactString(rawMessage) : event,
    "event.action": event,
    "event.dataset": EVENT_DATASET,
    "event.kind": errorPayload ? "error" : "event",
    "event.outcome":
      typeof extras["event.outcome"] === "string"
        ? extras["event.outcome"]
        : undefined,
    "service.name": SERVICE_NAME,
    "service.version": SERVICE_VERSION,
    "service.environment": SERVICE_ENV,
    "process.pid": process.pid,
    "host.name": HOST_NAME,
    "trace.id": context.requestId,
    "transaction.id": context.route ?? context.action,
    "http.request.method": context.method ?? extras["http.request.method"],
    "url.path": context.path ?? extras["url.path"],
    "http.request.referrer": context.referer,
    "user_agent.original": context.userAgent,
    "client.ip": context.ip,
    "user.id": context.userId,
    "user.email": context.userEmail ?? undefined,
    "user.role": context.userRole,
    "error": errorPayload,
  };

  const line = safeStringify(record);

  if (CONSOLE_ENABLED) {
    const stream = level === "warn" || level === "error" ? process.stderr : process.stdout;
    try {
      stream.write(`${line}\n`);
    } catch {
      /* a closed stdio pipe must not break the request */
    }
  }

  writeLine(line);
}

function createLogger(bindings: LogFields = {}): Logger {
  const merge = (fields?: LogFields): LogFields => ({ ...bindings, ...fields });

  return {
    debug: (event, fields) => emit("debug", event, merge(fields)),
    info: (event, fields) => emit("info", event, merge(fields)),
    warn: (event, fields) => emit("warn", event, merge(fields)),
    error: (event, fields) => emit("error", event, merge(fields)),
    exception: (event, error, fields) =>
      emit("error", event, merge({ ...fields, error })),
    child: (extra) => createLogger({ ...bindings, ...extra }),
  };
}

export const logger: Logger = createLogger();

/** Resolves once every queued line has been handed to the file sink. */
export function flushLogs(): Promise<void> {
  return writeQueue;
}

/** Description of the active sink, useful in a startup log line. */
export function logSinkInfo(): LogFields {
  return {
    "log.file.enabled": FILE_ENABLED && !fileSinkDisabled,
    "log.file.directory": LOG_DIR,
    "log.console.enabled": CONSOLE_ENABLED,
    "log.level": MIN_LEVEL,
  };
}
