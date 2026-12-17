// @vitest-environment node
/** "Verify with X" through X's own OAuth 2.0 (PKCE): the link made before the tap, the state check, the return. */
import {createHash} from "node:crypto";
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {NextRequest} from "next/server";
import {openOAuthState, safeBack, sealOAuthState, startXOAuth, X_OAUTH_COOKIE, X_SCOPES} from "@/lib/x-oauth";
import {openXSession, X_SESSION_COOKIE, xCookieSecret} from "@/lib/x-session";

const SITE = "https://drops.example";
const start = await import("@/app/api/x/start/route");
const callback = await import("@/app/api/x/callback/route");
const me = await import("@/app/api/x/me/route");

beforeAll(() => {
  vi.stubEnv("XMAS_DROPS_SECRET", "test-drops-secret");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("x-oauth helpers", () => {
  it("makes a PKCE link to x.com with read-only scopes, and keeps only on-site paths to come back to", () => {
    const {url, state} = startXOAuth({id: "client"}, `${SITE}/api/x/callback`, "/d/42");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(u.searchParams.get("code_challenge")).toBe(createHash("sha256").update(state.verifier).digest("base64url"));
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toBe(X_SCOPES);
    expect(u.searchParams.get("redirect_uri")).toBe(`${SITE}/api/x/callback`);
    expect(state.back).toBe("/d/42");
    expect(safeBack("//evil.example/x")).toBe("/");
    expect(safeBack("https://evil.example")).toBe("/");
    const sealed = sealOAuthState("k", state);
    expect(openOAuthState("k", sealed)?.verifier).toBe(state.verifier);
    expect(openOAuthState("other", sealed)).toBeNull();
  });
});

describe("/api/x/start, /api/x/callback and /api/x/me", () => {
  it("is off without X_CLIENT_ID: no link, and `available: false`", async () => {
    vi.stubEnv("X_CLIENT_ID", "");
    expect(await start.GET(new NextRequest(`${SITE}/api/x/start?back=/d/1`)).json()).toEqual({url: null});
    expect(await (await me.GET(new NextRequest(`${SITE}/api/x/me`))).json()).toEqual({available: false, signedIn: false});
  });

  it("signs in: state matches, the code is swapped, X says who, the cookie is set, back to the drop", async () => {
    vi.stubEnv("X_CLIENT_ID", "client");
    vi.stubEnv("X_CLIENT_SECRET", "secret");
    const s = start.GET(new NextRequest(`${SITE}/api/x/start?back=${encodeURIComponent("/d/9")}`));
    const {url} = (await s.json()) as {url: string};
    const cookie = (s.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie.startsWith(`${X_OAUTH_COOKIE}=`)).toBe(true);
    const state = new URL(url).searchParams.get("state")!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string | URL, init?: RequestInit) => {
        if (String(u) === "https://api.x.com/2/oauth2/token") {
          expect((init?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("client:secret").toString("base64")}`);
          return Response.json({access_token: "x-user-token-12345678901234567890"});
        }
        return Response.json({data: {id: "123456", username: "santa"}});
      }),
    );
    const r = await callback.GET(new NextRequest(`${SITE}/api/x/callback?code=abc&state=${state}`, {headers: {cookie}}));
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(`${SITE}/d/9?x=ok`);
    const sessionCookie = r.headers.getSetCookie().find((c) => c.startsWith(`${X_SESSION_COOKIE}=`))!;
    const sealed = sessionCookie.split(";")[0]!.slice(X_SESSION_COOKIE.length + 1);
    expect(openXSession(xCookieSecret()!, sealed)).toMatchObject({id: "123456", username: "santa", token: "x-user-token-12345678901234567890"});
    const who = await (await me.GET(new NextRequest(`${SITE}/api/x/me`, {headers: {cookie: `${X_SESSION_COOKIE}=${sealed}`}}))).json();
    expect(who).toEqual({available: true, signedIn: true, login: "santa"});
  });

  it("refuses a state that isn't this browser's, and passes on a cancel", async () => {
    const s = start.GET(new NextRequest(`${SITE}/api/x/start?back=/d/9`));
    const cookie = (s.headers.get("set-cookie") ?? "").split(";")[0]!;
    const wrong = await callback.GET(new NextRequest(`${SITE}/api/x/callback?code=abc&state=forged`, {headers: {cookie}}));
    expect(wrong.headers.get("location")).toBe(`${SITE}/d/9?x=expired`);
    const state = new URL(((await s.clone().json()) as {url: string}).url).searchParams.get("state");
    const cancelled = await callback.GET(new NextRequest(`${SITE}/api/x/callback?error=access_denied&state=${state}`, {headers: {cookie}}));
    expect(cancelled.headers.get("location")).toBe(`${SITE}/d/9?x=cancelled`);
  });
});
