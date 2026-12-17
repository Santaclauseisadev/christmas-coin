import {describe, expect, it} from "vitest";
import {hashPassword, login, openDesk, passwordProblem, sealDesk, setPassword, storedPassword, verifyPassword} from "@/drops/desk";
import {MemoryDropsStore} from "@/drops/store";

const ROOT = Buffer.alloc(32, 7);
const NOW = 1_800_000_000;

describe("admin desk password", () => {
  it("stores only a hash, and checks guesses against it", async () => {
    const h = await hashPassword("tinsel and holly 2026");
    expect(h).not.toContain("tinsel");
    expect(await verifyPassword("tinsel and holly 2026", h)).toBe(true);
    expect(await verifyPassword("tinsel and holly 2025", h)).toBe(false);
  });

  it("refuses short or trivial passwords", () => {
    expect(passwordProblem("short")).toMatch(/12 characters/);
    expect(passwordProblem("aaaaaaaaaaaaaaa")).toMatch(/harder/);
    expect(passwordProblem("a long enough phrase")).toBeNull();
  });

  it("opens a session on the right password, and a new password signs old sessions out", async () => {
    const store = new MemoryDropsStore();
    expect(await login(store, ROOT, "anything at all", "ip1", NOW)).toMatchObject({ok: false, status: 409});
    await setPassword(store, "first desk password", NOW, "admin");
    expect(await login(store, ROOT, "wrong password!!", "ip1", NOW)).toMatchObject({ok: false, status: 401});
    const r = await login(store, ROOT, "first desk password", "ip1", NOW);
    expect(r.ok).toBe(true);
    const cookie = r.ok ? r.cookie : "";
    expect(openDesk(ROOT, cookie, await storedPassword(store), NOW + 60)).toBe(true);
    expect(openDesk(ROOT, cookie, await storedPassword(store), NOW + 13 * 3600)).toBe(false);
    expect(openDesk(Buffer.alloc(32, 8), cookie, await storedPassword(store), NOW)).toBe(false);
    await setPassword(store, "second desk password", NOW, "admin");
    expect(openDesk(ROOT, cookie, await storedPassword(store), NOW + 60)).toBe(false);
    expect(openDesk(ROOT, sealDesk(ROOT, (await storedPassword(store))!, NOW), await storedPassword(store), NOW + 60)).toBe(true);
  });

  it("limits wrong guesses per address and in total", async () => {
    const store = new MemoryDropsStore();
    await setPassword(store, "the right password", NOW, "admin");
    for (let i = 0; i < 8; i++) await login(store, ROOT, `guess number ${i}`, "ip1", NOW);
    expect(await login(store, ROOT, "the right password", "ip1", NOW)).toMatchObject({ok: false, status: 429});
    expect((await login(store, ROOT, "the right password", "ip2", NOW)).ok).toBe(true);
    for (let i = 0; i < 40; i++) await login(store, ROOT, `guess ${i}`, `addr${i}`, NOW);
    expect(await login(store, ROOT, "the right password", "ip3", NOW)).toMatchObject({ok: false, status: 429});
    expect((await login(store, ROOT, "the right password", "ip3", NOW + 16 * 60)).ok).toBe(true);
  });
});
