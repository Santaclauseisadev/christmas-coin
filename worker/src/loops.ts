import type {Logger} from "./log.js";

/**
 * A job run on an interval, never overlapping itself: the next run starts `intervalMs` after the
 * previous one started, or at once if it overran. `stop()` cancels the next run and resolves when
 * the current one (if any) has finished.
 */

export interface LoopSpec {
  readonly name: string;
  readonly intervalMs: number;
  readonly run: () => Promise<string>;
  /** Errors that need a person (wrong key, empty relayer) are logged as alarms. */
  readonly isAlarm?: (e: unknown) => boolean;
}

export interface Loop {
  readonly name: string;
  stop(): Promise<void>;
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

export function startLoop(spec: LoopSpec, log: Logger): Loop {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let current: Promise<void> | null = null;

  const tick = async () => {
    timer = null;
    if (stopped) return;
    const started = Date.now();
    current = (async () => {
      try {
        const out = await spec.run();
        log.info(out, {job: spec.name, ms: Date.now() - started});
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (spec.isAlarm?.(e)) log.error(`ALARM: ${message}`, {job: spec.name, alarm: true});
        else log.error(`${spec.name} failed: ${message}`, {job: spec.name});
      }
    })();
    await current;
    current = null;
    if (!stopped) timer = setTimeout(tick, Math.max(0, started + spec.intervalMs - Date.now()));
  };
  timer = setTimeout(tick, 0);

  return {
    name: spec.name,
    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (current !== null) await current;
    },
  };
}
