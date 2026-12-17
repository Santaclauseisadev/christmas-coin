// @vitest-environment node
/** The schema the site creates matches the payout worker's, statement for statement; the privacy bands are the shared labels. */
import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {distanceBand} from "@/drops/geo";
import {DROPS_SCHEMA} from "@/drops/schema";

const WORKER_SQL = join(__dirname, "..", "..", "worker", "src", "schema.sql");

describe("schema", () => {
  it("creates the drops tables", () => {
    const all = DROPS_SCHEMA.join("\n");
    for (const t of ["drop_nft", "drop_conditions", "drop_eligible", "drop_funding", "drop_quotes", "drops", "drop_claims", "drop_attempts", "drop_codes", "drop_devices", "drop_wallets", "drop_nonces", "drop_push_subs", "sleigh_settings", "sleigh_spawns", "sleigh_trail"]) expect(all).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`));
  });

  it.skipIf(!existsSync(WORKER_SQL))("is the worker's schema.sql", () => {
    const body = readFileSync(WORKER_SQL, "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("--"))
      .join("\n");
    const stmts = body
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    // Indentation inside a statement doesn't matter to Postgres; the words and their order do.
    const flat = (x: string) => x.replace(/\s+/g, " ").trim();
    expect(DROPS_SCHEMA.map(flat)).toEqual(stmts.map(flat));
  });

  it("uses the shared distance band labels", () => {
    expect([10, 50, 300, 2_000, 20_000, 200_000, 900_000].map(distanceBand)).toEqual(["0-25m", "25-100m", "100-500m", "500m-5km", "5-50km", "50-500km", "500km+"]);
  });
});
