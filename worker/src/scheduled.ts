import {loadDropsEnv} from "./chain.js";
import {migrate, postgresDb, type Db} from "./db.js";
import {createLogger} from "./log.js";
import {PayoutAlarm, runPayout, runPrivacy} from "./payout.js";
import {loadPushEnv, runPush, webPusher} from "./push.js";
import {DropsStore} from "./store.js";

/**
 * The jobs as single runs, for Vercel Schedules: each scheduled function call does one run and
 * returns. One database pool and one migration check per function instance; the payout lock in
 * the database still stops two runs from paying at once.
 */

/** A payout run stops taking new claims after this, well inside the function's time limit. */
export const SCHEDULED_PAYOUT_BUDGET_MS = 4 * 60_000;

const log = createLogger();
let ready: Promise<{db: Db; store: DropsStore}> | null = null;

function setup(): Promise<{db: Db; store: DropsStore}> {
  if (ready === null) {
    ready = (async () => {
      const url = (process.env["DATABASE_URL"] ?? "").trim();
      if (url === "") throw new Error("DATABASE_URL is not set");
      const db = postgresDb(url);
      const applied = await migrate(db);
      if (applied.length > 0) log.info("migrations applied", {applied});
      return {db, store: new DropsStore(db)};
    })();
    ready.catch(() => {
      ready = null;
    });
  }
  return ready;
}

export type JobName = "payout" | "push" | "privacy";

export async function runScheduled(job: JobName): Promise<void> {
  const {store} = await setup();
  const started = Date.now();
  try {
    if (job === "payout") {
      const env = loadDropsEnv();
      if (!env.ok) {
        log.warn("payouts NOT configured: skipped", {missing: env.missing});
        return;
      }
      const d = env.drops;
      await runPayout({store, chain: d.chain, settleSecs: d.settleSecs, budgetMs: SCHEDULED_PAYOUT_BUDGET_MS, shouldStop: () => false, log: (msg, fields) => log.warn(msg, {job, ...fields})});
    } else if (job === "push") {
      const pushEnv = loadPushEnv();
      if (pushEnv === null) return;
      await runPush({store, pusher: webPusher(pushEnv), shouldStop: () => false, log: (msg, fields) => log.warn(msg, {job, ...fields})});
    } else {
      await runPrivacy(store);
    }
    log.info("run finished", {job, ms: Date.now() - started});
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof PayoutAlarm) log.error(`ALARM: ${msg}`, {job, alarm: true});
    else log.error("run failed", {job, error: msg});
    throw e;
  }
}
