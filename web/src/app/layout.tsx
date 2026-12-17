import type {Metadata, Viewport} from "next";
import Link from "next/link";
import type {ReactNode} from "react";
import {TreeLogo} from "@/components/logo";
import "./globals.css";

export const metadata: Metadata = {
  title: {default: "Christmas Coin", template: "%s · Christmas Coin"},
  description: "Christmas Coin's trading fees fund prize drops for holders at real places. Find one, go there, claim it.",
  manifest: "/manifest.webmanifest",
};

export const viewport: Viewport = {themeColor: "#08241b", width: "device-width", initialScale: 1};

export default function RootLayout({children}: {children: ReactNode}) {
  return (
    <html lang="en">
      <body>
        <div className="snow" aria-hidden />
        <header className="no-print relative z-20 border-b border-white/10 bg-pine-deep/70 backdrop-blur">
          <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
            <Link href="/" className="group flex items-center gap-2 font-display text-lg font-bold">
              <TreeLogo className="h-9 w-9 transition-transform group-hover:rotate-[-6deg] group-hover:scale-110" /> Christmas Coin
            </Link>
            <div className="flex items-center gap-4 text-sm">
              <Link href="/drops" className="rounded-full bg-cranberry px-3 py-1.5 font-semibold transition hover:bg-cranberry-dark active:scale-95">Drops map</Link>
            </div>
          </nav>
          <div className="lights" aria-hidden>
            {Array.from({length: 40}, (_, i) => (
              <i key={i} />
            ))}
          </div>
        </header>
        {children}
        <footer className="no-print relative z-10 mx-auto max-w-6xl px-4 pb-10 text-sm text-frost/60">
          <div className="flex flex-wrap gap-4 border-t border-white/10 pt-6">
            <Link href="/privacy" className="hover:text-gold">Privacy</Link>
            <Link href="/terms" className="hover:text-gold">Terms</Link>
            <a href="https://x.com/Christmas_xyz" target="_blank" rel="noreferrer" className="hover:text-gold">X @Christmas_xyz</a>
            <span>Drops are for Christmas Coin holders. Not an investment.</span>
          </div>
        </footer>
      </body>
    </html>
  );
}
