"use client";

import {useState} from "react";
import {postJson} from "@/components/drops/client";
import {Qr} from "@/components/drops/qr";
import {Button, Card, Field, inputClass, Notice} from "@/components/ui";
import {AdminGate} from "./admin-gate";

interface Batch {
  drop: {id: string; title: string};
  codes: {code: string; url: string}[];
  issued: number;
  limit: number;
}

/**
 * Single-use codes on a printable sheet: each card's QR opens the claim page with its code. The
 * server keeps only hashes, so print or save this page now: a lost sheet can't be shown again
 * (make more codes instead).
 */
export function CodeSheet({id}: {id: string}) {
  return <AdminGate>{() => <Sheet id={id} />}</AdminGate>;
}

function Sheet({id}: {id: string}) {
  const [count, setCount] = useState("20");
  const [batch, setBatch] = useState<Batch | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const n = Number(count);
  const bad = !Number.isInteger(n) || n < 1 ? "Enter how many codes to make (1 to 500)." : n > 500 ? "At most 500 at a time." : null;

  async function make() {
    setBusy(true);
    setProblem(null);
    try {
      setBatch(await postJson<Batch>(`/api/drops/${id}/codes`, {count: n}));
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card className="no-print space-y-3">
        <h1 className="font-display text-2xl font-bold">Single-use code cards</h1>
        <p className="text-sm text-frost/80">Each card pays one claim. Codes are shown only once: print this page (or save it as PDF) straight after making them.</p>
        <Field label="How many codes">
          <input className={inputClass} inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} />
        </Field>
        <Button onClick={() => void make()} busy={busy} disabledReason={bad}>
          Make codes
        </Button>
        {batch ? (
          <>
            <Notice tone="ok">
              {batch.codes.length} new codes for &quot;{batch.drop.title}&quot; ({batch.issued} of {batch.limit} made so far).
            </Notice>
            <Button tone="gold" onClick={() => window.print()}>
              Print the sheet
            </Button>
          </>
        ) : null}
        {problem ? <Notice tone="error">{problem}</Notice> : null}
      </Card>
      {batch ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 print:grid-cols-3 print:gap-2">
          {batch.codes.map((c) => (
            <div key={c.code} className="break-inside-avoid rounded-xl bg-white p-3 text-center text-black">
              <p className="text-xs font-bold">Christmas Coin drop</p>
              <p className="truncate text-xs">{batch.drop.title}</p>
              <Qr text={c.url} label="Claim code" className="mx-auto my-2 aspect-square w-full max-w-40" />
              <p className="font-mono text-[10px] break-all">{c.code}</p>
              <p className="mt-1 text-[10px]">Scan at the spot · one claim · free</p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
