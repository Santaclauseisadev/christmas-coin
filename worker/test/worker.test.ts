import {describe, expect, it} from "vitest";
import {migrate} from "../src/db.js";
import {SCHEDULE, buildJobs} from "../src/jobs.js";
import {createLogger} from "../src/log.js";
import {DAY_MS, MINUTE_MS, startLoop} from "../src/loops.js";
import {PayoutAlarm, type DropsChain} from "../src/payout.js";
import {DropsStore} from "../src/store.js";
import {pgliteDb, siteSchema} from "./helpers.js";

const quiet = createLogger("error");

describe("the worker", () => {
  it("pays every minute and trims attempts daily; pings only with VAPID keys; payouts only when configured", async () => {
    expect(SCHEDULE.payout).toBe(MINUTE_MS);
    expect(SCHEDULE.privacy).toBe(DAY_MS);
    const db = await pgliteDb();
    const store = new DropsStore(db);
    const base = {store, stopping: () => false, log: quiet};
    expect(buildJobs({...base, drops: null, pusher: null}).map((j) => j.name)).toEqual(["privacy"]);
    const drops = {chain: {} as DropsChain, programId: "x", settleSecs: 120};
    const jobs = buildJobs({...base, drops, pusher: {send: async () => undefined}});
    expect(jobs.map((j) => [j.name, j.intervalMs])).toEqual([
      ["payout", MINUTE_MS],
      ["push", 30_000],
      ["privacy", DAY_MS],
    ]);
    expect(jobs[0]!.isAlarm?.(new PayoutAlarm("x"))).toBe(true);
    expect(jobs[0]!.isAlarm?.(new Error("x"))).toBe(false);
    await db.close();
  });

  it("applies its own migrations once, beside the web app's tables", async () => {
    const db = await pgliteDb();
    for (const s of siteSchema()) await db.query(s);
    expect(await migrate(db)).toEqual(["0001_worker.sql"]);
    expect(await migrate(db)).toEqual([]);
    const tables = (await db.query<{t: string}>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)).map((r) => r.t);
    for (const t of ["drop_payout_lock", "drop_payout_retries", "drop_wallet_funders", "drop_funder_activity", "drops", "drop_claims", "drop_attempts", "drop_push_subs"]) expect(tables).toContain(t);
    await db.close();
  });

  it("never overlaps a run with itself, and stop() waits for the run in hand", async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    let release: () => void = () => undefined;
    const loop = startLoop(
      {
        name: "t",
        intervalMs: 1,
        run: async () => {
          runs++;
          running++;
          maxRunning = Math.max(maxRunning, running);
          await new Promise<void>((r) => {
            release = r;
            setTimeout(r, 20);
          });
          running--;
          return "ok";
        },
      },
      quiet,
    );
    await new Promise((r) => setTimeout(r, 70));
    const stopped = loop.stop();
    release();
    await stopped;
    const after = runs;
    await new Promise((r) => setTimeout(r, 30));
    expect(maxRunning).toBe(1);
    expect(runs).toBeGreaterThan(1);
    expect(runs).toBe(after);
    expect(running).toBe(0);
  });
});
