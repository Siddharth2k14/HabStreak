import "dotenv/config";
import prisma from "../config/prisma.ts";
import { publishOutboxBatch } from "../messaging/outbox.publisher.ts";

const POLL_INTERVAL_MS = 2000;
const MAX_BACKOFF_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;

const shutdownController = new AbortController();
const { signal } = shutdownController;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) return resolve();

  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };

  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, {
    once: true
  });
});

const runPoller = async (): Promise<void> => {
  console.log(`[Outbox Poller] Started (polling every ${POLL_INTERVAL_MS}ms)...`);

  let consecutiveFailures = 0;
  while (!signal.aborted) {
    let processed: number | void = 0;

    try {
      processed = await publishOutboxBatch();
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures++;
      console.error(
        `[Outbox Poller] Batch failed (${consecutiveFailures} in a row):`,
        error instanceof Error ? error.message : error,
      );
    }

    if (signal.aborted) break;

    if (consecutiveFailures > 0) {
      await sleep(Math.min(POLL_INTERVAL_MS * 2 ** consecutiveFailures, MAX_BACKOFF_MS));
    } else if (processed === 0) {
      await sleep(POLL_INTERVAL_MS);
    }
  }
};

const poller = runPoller();

const shutdown = async (sig: string): Promise<void> => {
  if (signal.aborted) return;
  console.log(`[Outbox Poller] Received ${sig}. Shutting down...`);
  shutdownController.abort();

  setTimeout(() => {
    console.error("[Outbox Poller] Shutdown timed out. Forcing exit.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  try {
    await poller; // waits for the in-flight batch
    await prisma.$disconnect();
    console.log("[Outbox Poller] Shutdown complete.");
    process.exit(0);
  } catch (error) {
    console.error("[Outbox Poller] Error during shutdown:", error);
    process.exit(1);
  }  
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));