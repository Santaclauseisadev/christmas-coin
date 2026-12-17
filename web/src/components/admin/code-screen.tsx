"use client";

import {useEffect, useState} from "react";
import {getJson} from "@/components/drops/client";
import {Qr} from "@/components/drops/qr";
import {AdminGate} from "./admin-gate";

/**
 * The rotating code, for a screen at the event: a big QR code that changes every 30 seconds, so a
 * photo shared online stops working almost at once. Keep this page open full screen.
 */
export function CodeScreen({id}: {id: string}) {
  return <AdminGate>{() => <Screen id={id} />}</AdminGate>;
}

function Screen({id}: {id: string}) {
  const [c, setC] = useState<{code: string; url: string; secondsLeft: number} | null>(null);
  const [left, setLeft] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let timer = 0;
    let stop = false;
    const load = async () => {
      try {
        const r = await getJson<{code: string; url: string; secondsLeft: number}>(`/api/drops/${id}/code`);
        if (stop) return;
        setC(r);
        setLeft(r.secondsLeft);
        setProblem(null);
        timer = window.setTimeout(() => void load(), Math.max(1, r.secondsLeft) * 1000 + 300);
      } catch (e) {
        if (stop) return;
        setProblem((e as Error).message);
        timer = window.setTimeout(() => void load(), 5_000);
      }
    };
    void load();
    const tick = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1_000);
    return () => {
      stop = true;
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [id]);

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="font-display text-3xl font-bold sm:text-5xl">Scan to claim your Christmas Coin drop</h1>
      <p className="text-frost/80">Point your phone&apos;s camera here. You need to be at this spot.</p>
      {c ? <Qr text={c.url} label="Drop claim code" className="aspect-square w-full max-w-[min(80vh,32rem)] rounded-2xl p-3" /> : <div className="aspect-square w-full max-w-md rounded-2xl bg-white/10" />}
      {c ? <p className="font-mono text-2xl tracking-widest text-gold">{c.code}</p> : null}
      <p className="text-sm text-frost/70">New code in {left} s</p>
      {problem ? <p className="text-gold-soft">{problem}</p> : null}
    </div>
  );
}
