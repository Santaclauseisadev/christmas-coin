import type {DropsEnv} from "./chain.js";
import {DAY_MS, MINUTE_MS, type LoopSpec} from "./loops.js";
import type {Logger} from "./log.js";
import {PayoutAlarm, runPayout, runPrivacy} from "./payout.js";
import {runPush, type Pusher} from "./push.js";
import type {DropsStore} from "./store.js";

/** How often each job runs. */
export const SCHEDULE = {
  payout: MINUTE_MS,
  push: 30_000,
  privacy: DAY_MS,
} as const;

export interface JobDeps {
  readonly store: DropsStore;
  /** Null: payouts are not configured (missing env); the payout job is left out. */
  readonly drops: DropsEnv | null;
  /** Null: no VAPID keys; the ping job is left out. */
  readonly pusher: Pusher | null;
  /** True once shutdown began: runs finish the claim in hand and stop. */
  readonly stopping: () => boolean;
  readonly log: Logger;
}

export function buildJobs(deps: JobDeps): LoopSpec[] {
  const {store, drops, pusher, stopping, log} = deps;
  const jobs: LoopSpec[] = [];
  if (drops !== null) {
    jobs.push({
      name: "payout",
      intervalMs: SCHEDULE.payout,
      run: () => runPayout({store, chain: drops.chain, settleSecs: drops.settleSecs, shouldStop: stopping, log: (msg, fields) => log.warn(msg, {job: "payout", ...fields})}),
      isAlarm: (e) => e instanceof PayoutAlarm,
    });
  }
  if (pusher !== null) {
    jobs.push({
      name: "push",
      intervalMs: SCHEDULE.push,
      run: () => runPush({store, pusher, shouldStop: stopping, log: (msg, fields) => log.warn(msg, {job: "push", ...fields})}),
    });
  }
  jobs.push({name: "privacy", intervalMs: SCHEDULE.privacy, run: () => runPrivacy(store)});
  return jobs;
}
