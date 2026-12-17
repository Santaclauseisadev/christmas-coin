"use client";

import {useEffect, useRef, useState} from "react";
import {Button} from "@/components/ui";

interface Detector {
  detect(source: CanvasImageSource): Promise<{rawValue: string}[]>;
}
type DetectorCtor = new (opts: {formats: string[]}) => Detector;

/** The code inside a drop's QR link (`…/d/<id>#<code>`) or a typed code; or why it can't be used. */
export function codeFromQr(raw: string, dropId: string): {code: string} | {error: string} {
  const t = raw.trim();
  const m = /\/d\/(\d{1,20})#([0-9A-Za-z-]{6,40})$/.exec(t);
  if (m === null) return /^[0-9A-Za-z-]{6,40}$/.test(t) ? {code: t} : {error: "That isn't a Christmas Coin drop code."};
  if (m[1] !== dropId) return {error: "That code belongs to a different drop."};
  return {code: m[2]!};
}

/**
 * In-page QR scanning where the browser offers the Barcode Detection API (Chrome on Android). On
 * other phones the camera app opens the QR link directly, so nothing is shown. The camera runs only
 * while scanning and no image leaves the phone.
 */
export function CodeScanner({dropId, onCode}: {dropId: string; onCode: (code: string) => void}) {
  const [supported, setSupported] = useState(false);
  const [on, setOn] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    // Feature detection has to wait for the browser.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSupported("BarcodeDetector" in window && !!navigator.mediaDevices?.getUserMedia);
  }, []);

  useEffect(() => {
    if (!on) return;
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    const detector = new (window as unknown as {BarcodeDetector: DetectorCtor}).BarcodeDetector({formats: ["qr_code"]});
    navigator.mediaDevices
      .getUserMedia({video: {facingMode: "environment"}, audio: false})
      .then(async (s) => {
        stream = s;
        if (stopped || video.current === null) return;
        video.current.srcObject = s;
        await video.current.play();
        const tick = async () => {
          if (stopped || video.current === null) return;
          const raw = (await detector.detect(video.current).catch(() => []))[0]?.rawValue;
          if (raw !== undefined) {
            const r = codeFromQr(raw, dropId);
            if ("code" in r) {
              setOn(false);
              onCode(r.code);
              return;
            }
            setProblem(r.error);
          }
          timer = window.setTimeout(() => void tick(), 300);
        };
        void tick();
      })
      .catch(() => {
        setProblem("The camera couldn't be opened. Use your phone's camera app instead.");
        setOn(false);
      });
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [on, dropId, onCode]);

  if (!supported) return null;
  return (
    <div className="space-y-2">
      {on ? <video ref={video} playsInline muted className="aspect-square w-full max-w-xs rounded-xl bg-black object-cover" /> : null}
      <Button
        tone="ghost"
        onClick={() => {
          setProblem(null);
          setOn(!on);
        }}
      >
        {on ? "Stop scanning" : "Scan the code with the camera"}
      </Button>
      {problem !== null ? <p className="text-sm text-gold-soft">{problem}</p> : null}
    </div>
  );
}
