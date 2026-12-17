"use client";

import QRCode from "qrcode";
import {useEffect, useState} from "react";

/** A QR code drawn as inline SVG, so it stays sharp on a big screen and on paper. */
export function Qr({text, className = "", label}: {text: string; className?: string; label: string}) {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void QRCode.toString(text, {type: "svg", errorCorrectionLevel: "M", margin: 1, color: {dark: "#000000", light: "#ffffff"}}).then((s) => {
      if (live) setSvg(s);
    });
    return () => {
      live = false;
    };
  }, [text]);
  return <div role="img" aria-label={label} className={`bg-white [&>svg]:block [&>svg]:h-full [&>svg]:w-full ${className}`} dangerouslySetInnerHTML={svg === null ? undefined : {__html: svg}} />;
}
