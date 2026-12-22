import { runAllProbes } from "./probes.js";
import { getRedisClient } from "./redis.js";
import { CHECK_INTERVAL_MS } from "./state.js";
import { RedisMonitorStore } from "./store.js";

let stopScheduler: (() => void) | null = null;

export async function runMonitoringCycle(timestamp = Date.now()): Promise<void> {
  const client = await getRedisClient();
  const store = new RedisMonitorStore(client);
  if (!(await store.claimMinute(timestamp))) return;

  const results = await runAllProbes();
  await store.saveCycle(results, timestamp);
  // One line per probe, so log searches can match a service and its result together.
  for (const { serviceId, success, latencyMs, errorCode } of results) {
    console.info(
      `[uptime] probe ${serviceId} ${success ? "ok" : `failed:${errorCode}`} ${latencyMs}ms`,
    );
  }
}

function runSafely(): void {
  void runMonitoringCycle().catch((error) => {
    console.error("[uptime] monitoring cycle failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

export function startMonitorScheduler(): () => void {
  if (stopScheduler) return stopScheduler;

  let interval: ReturnType<typeof setInterval> | undefined;
  const delayToBoundary = CHECK_INTERVAL_MS - (Date.now() % CHECK_INTERVAL_MS);
  runSafely();
  const boundaryTimer = setTimeout(() => {
    runSafely();
    interval = setInterval(runSafely, CHECK_INTERVAL_MS);
    interval.unref();
  }, delayToBoundary);
  boundaryTimer.unref();

  stopScheduler = () => {
    clearTimeout(boundaryTimer);
    if (interval) clearInterval(interval);
    stopScheduler = null;
  };
  return stopScheduler;
}
