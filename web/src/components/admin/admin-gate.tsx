"use client";

import {useEffect, useState, type ReactNode} from "react";
import {isPhone, linkedWallet, startConnect, startSignMessage, takeLinkReturn} from "@/components/deeplink";
import {adminOneTap, adminSession, getJson, adminSignIn, adminSignOut, manageMessage, openSession, shortAddress, type Session} from "@/components/drops/client";
import {Button, Card, Notice} from "@/components/ui";
import {canOneTap, connectWallet, disconnectWallet, useWallet} from "@/components/wallet";

/**
 * Team pages sit behind this: sign in with a wallet on the admin list (a free signed message, no
 * transaction). The server re-checks the list on every call, so this only decides what to show.
 */
export function AdminGate({children, allowDesk = false}: {children: (wallet: string) => ReactNode; allowDesk?: boolean}) {
  const [session, setSession] = useState<Session | null>(null);
  // Opened with the desk password (no wallet): the page shows, and anything that signs says so.
  const [desk, setDesk] = useState<boolean | null>(allowDesk ? null : false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const {wallets, account, connecting} = useWallet();

  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    setPhone(isPhone());
    setLinked(linkedWallet()?.address ?? null);
    const ret = takeLinkReturn();
    if (ret?.kind === "error") setProblem(ret.message);
    if (ret?.kind === "signed") {
      setBusy(true);
      openSession(ret.message, ret.signature)
        .then(setSession)
        .catch((e: Error) => setProblem(e.message))
        .finally(() => setBusy(false));
      return;
    }
    /* eslint-enable react-hooks/set-state-in-effect */
    void adminSession().then(setSession);
    if (allowDesk)
      void getJson<{access: {via: string} | null}>("/api/desk").then(
        (r) => setDesk(r.access?.via === "password"),
        () => setDesk(false),
      );
  }, [allowDesk]);

  async function signIn(run: () => Promise<Session>) {
    setBusy(true);
    setProblem(null);
    try {
      setSession(await run());
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await adminSignOut();
    await disconnectWallet();
    setSession({signedIn: false});
  }

  if (session === null || desk === null) return <p className="text-frost/70">Checking your sign-in…</p>;

  if (desk && !(session.signedIn && session.admin)) {
    return (
      <div className="space-y-4">
        <div className="no-print flex flex-wrap items-center justify-between gap-3 text-sm text-frost/75">
          <span>Opened with the desk password. Creating, ending or funding drops needs an admin wallet.</span>
          <a href="/admin" className="text-gold underline">
            Back to the desk
          </a>
        </div>
        {children("")}
      </div>
    );
  }

  if (session.signedIn && session.admin && session.wallet) {
    return (
      <div className="space-y-4">
        <div className="no-print flex items-center justify-between gap-3 text-sm text-frost/75">
          <span>
            Signed in as <code>{shortAddress(session.wallet)}</code>
            {account !== null && account.address !== session.wallet ? <span className="text-gold-soft"> · your wallet is now on {shortAddress(account.address)}: switch back to sign transactions</span> : null}
          </span>
          <button type="button" className="text-gold underline" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
        {children(session.wallet)}
      </div>
    );
  }

  return (
    <Card className="mx-auto max-w-md space-y-3">
      <h1 className="font-display text-2xl font-bold">Team sign-in</h1>
      <p className="text-sm text-frost/80">Sign in with a wallet on the team&apos;s admin list. It&apos;s a free signed message, not a transaction.</p>
      {session.signedIn && !session.admin ? <Notice tone="error">{shortAddress(session.wallet ?? "")} isn&apos;t on the admin list.</Notice> : null}
      {account !== null ? (
        <Button busy={busy} onClick={() => void signIn(() => adminSignIn(account.address))}>
          Sign in as {shortAddress(account.address)}
        </Button>
      ) : null}
      {account === null &&
        wallets.map((w) => (
          <Button key={w.name} tone="ghost" busy={busy || connecting} onClick={() => void (canOneTap(w) ? signIn(() => adminOneTap(w)) : connectWallet(w))}>
            {canOneTap(w) ? `Sign in with ${w.name}` : `Connect ${w.name}`}
          </Button>
        ))}
      {account === null && wallets.length === 0 && phone ? (
        linked !== null ? (
          <Button busy={busy} onClick={() => void manageMessage(linked).then((m) => startSignMessage(m, "/admin"), (e: Error) => setProblem(e.message))}>
            Sign in as {shortAddress(linked)}
          </Button>
        ) : (
          <>
            <Button tone="ghost" onClick={() => startConnect("phantom", "/admin")}>
              Connect Phantom
            </Button>
            <Button tone="ghost" onClick={() => startConnect("solflare", "/admin")}>
              Connect Solflare
            </Button>
            <p className="text-xs text-frost/60">To create or end drops from a phone, open this page in your wallet app&apos;s own browser instead.</p>
          </>
        )
      ) : null}
      {account === null && wallets.length === 0 && !phone ? <Notice>No Solana wallet found in this browser. Install Phantom or Solflare.</Notice> : null}
      {problem ? <Notice tone="error">{problem}</Notice> : null}
    </Card>
  );
}
