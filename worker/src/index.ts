import {loadDropsEnv} from "./chain.js";
import {migrate, postgresDb} from "./db.js";
import {buildJobs} from "./jobs.js";
import {createLogger} from "./log.js";
import {startLoop, type Loop} from "./loops.js";
import {loadPushEnv, webPusher, type Pusher} from "./push.js";
import {DropsStore} from "./store.js";

/**
 * The Christmas Coin drops worker: pays queued claims every minute, pings wallets whose prize
 * landed, and trims claim attempts older than 30 days once a day. See README.md.
 */

/** How long shutdown waits for a run in progress (a payout waits for its confirmation). */
const SHUTDOWN_GRACE_MS = 90_000;

async function main(): Promise<void> {
  const log = createLogger();
  const url = (process.env["DATABASE_URL"] ?? "").trim();
  if (url === "") {
    log.error("DATABASE_URL is not set");
    process.exit(1);
  }

  const db = postgresDb(url);
  const applied = await migrate(db);
  if (applied.length > 0) log.info("migrations applied", {applied});
  const store = new DropsStore(db);

  const env = loadDropsEnv();
  if (env.ok) log.info("payouts configured", {program: env.drops.programId, relayer: env.drops.chain.relayer, settleSecs: env.drops.settleSecs});
  else log.warn("payouts NOT configured: the payout job is off", {missing: env.missing});

  let pusher: Pusher | null = null;
  const pushEnv = loadPushEnv();
  if (pushEnv === null) log.info("push pings off (XMAS_VAPID_PUBLIC_KEY / XMAS_VAPID_PRIVATE_KEY not set)");
  else {
    try {
      pusher = webPusher(pushEnv);
      log.info("push pings on", {subject: pushEnv.subject});
    } catch (e) {
      log.error("push pings off: the VAPID keys are not valid", {error: e instanceof Error ? e.message : String(e)});
    }
  }

  let stopping = false;
  const loops: Loop[] = buildJobs({store, drops: env.ok ? env.drops : null, pusher, stopping: () => stopping, log}).map((spec) => startLoop(spec, log));
  log.info("worker started", {jobs: loops.map((l) => l.name)});

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", {signal});
    const force = setTimeout(() => {
      log.error("shutdown took too long; exiting");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    force.unref();
    await Promise.all(loops.map((l) => l.stop()));
    await db.close().catch(() => undefined);
    log.info("stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  // Never print env values; the message alone.
  process.stderr.write(JSON.stringify({at: new Date().toISOString(), level: "error", msg: `worker failed to start: ${e instanceof Error ? e.message : String(e)}`}) + "\n");
  process.exit(1);
});
