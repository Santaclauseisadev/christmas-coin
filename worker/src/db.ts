import {readFile, readdir} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import pg from "pg";

/**
 * The worker's database handle: the smallest surface it needs, so the same code runs against a
 * real Postgres (node-postgres, in production) and an in-process one (PGlite, in the tests).
 */
export interface Db {
  /** One parameterised statement ($1, $2, ...); its rows. */
  query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]>;
  /** A script of several statements, no parameters (migrations). */
  exec(script: string): Promise<void>;
  close(): Promise<void>;
}

export function postgresDb(connectionString: string): Db {
  const ssl = /sslmode=(require|verify)/.test(connectionString) || process.env["PGSSLMODE"] === "require" ? {rejectUnauthorized: false} : undefined;
  const pool = new pg.Pool({connectionString, max: 4, ssl});
  // A dropped idle connection must not crash the process; the next query reconnects.
  pool.on("error", () => undefined);
  return {
    async query<T>(text: string, params: readonly unknown[] = []) {
      const r = await pool.query(text, params as unknown[]);
      return r.rows as T[];
    },
    async exec(script: string) {
      const client = await pool.connect();
      try {
        await client.query(script);
      } catch (e) {
        // A failed script can leave its transaction open on this connection: close it first.
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));
/** Any fixed number: serialises concurrent migrations from two instances starting together. */
const MIGRATION_LOCK = 72_251_225;

/**
 * Applies the worker's own `.sql` migrations not applied yet, in filename order, each in one
 * transaction with the row that records it. The web app's tables are the web app's to create.
 */
export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS xmas_worker_migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`);
  const done = new Set((await db.query<{name: string}>(`SELECT name FROM xmas_worker_migrations`)).map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^[\w.-]+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const body = await readFile(MIGRATIONS_DIR + f, "utf8");
    await db.exec(
      `BEGIN;\nSELECT pg_advisory_xact_lock(${MIGRATION_LOCK});\n${body}\n;INSERT INTO xmas_worker_migrations (name, applied_at) VALUES ('${f}', ${Math.floor(Date.now() / 1000)}) ON CONFLICT (name) DO NOTHING;\nCOMMIT;`,
    );
    applied.push(f);
  }
  return applied;
}
