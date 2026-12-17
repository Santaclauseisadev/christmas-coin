import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {PGlite} from "@electric-sql/pglite";
import type {Db} from "../src/db.js";

/** An in-process Postgres (PGlite: the real server compiled to WebAssembly) behind the worker's Db. */
export async function pgliteDb(): Promise<Db> {
  const client = new PGlite();
  await client.waitReady;
  return {
    async query<T>(text: string, params: readonly unknown[] = []) {
      return (await client.query(text, params as unknown[])).rows as T[];
    },
    async exec(script: string) {
      await client.exec(script);
    },
    close: () => client.close(),
  };
}

/** The web app's drops tables, from `src/schema.sql`. */
export function siteSchema(): string[] {
  const sql = readFileSync(fileURLToPath(new URL("../src/schema.sql", import.meta.url)), "utf8");
  return sql
    .split("\n")
    .filter((l) => !l.startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}
