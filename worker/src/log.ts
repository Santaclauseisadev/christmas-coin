/** JSON-lines logging to stdout/stderr; hosts like Render, Railway and Fly collect it as is. */

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = {debug: 10, info: 20, warn: 30, error: 40};

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: string = process.env["LOG_LEVEL"] ?? "info"): Logger {
  const min = ORDER[(level as Level) in ORDER ? (level as Level) : "info"];
  const emit = (l: Level) => (msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[l] < min) return;
    const line = JSON.stringify({at: new Date().toISOString(), level: l, msg, ...fields});
    if (ORDER[l] >= ORDER.warn) process.stderr.write(line + "\n");
    else process.stdout.write(line + "\n");
  };
  return {debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error")};
}
