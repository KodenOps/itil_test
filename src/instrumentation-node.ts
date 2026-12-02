import { logger, logSinkInfo } from "./lib/logging/logger";

/**
 * Node-only bootstrap. Imported lazily from `src/instrumentation.ts` so the
 * `node:fs` dependency never reaches the edge bundle.
 */
logger.info("service.start", {
  "event.category": "process",
  "event.action": "service.start",
  "service.runtime": "nodejs",
  "service.node_version": process.version,
  "service.platform": process.platform,
  ...logSinkInfo(),
});
