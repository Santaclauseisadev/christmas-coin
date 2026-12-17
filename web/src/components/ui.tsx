import Link from "next/link";
import type {ReactNode} from "react";

/**
 * Small building blocks shared by every page. Buttons are always shown: when one can't be used yet
 * it turns grey and says why underneath, rather than disappearing.
 */

type Tone = "primary" | "gold" | "ghost" | "danger";

const TONES: Record<Tone, string> = {
  primary: "bg-cranberry text-snow hover:bg-cranberry-dark",
  gold: "bg-gold text-pine-deep hover:bg-gold-soft",
  ghost: "bg-white/5 text-snow ring-1 ring-white/20 hover:bg-white/10",
  danger: "bg-transparent text-snow ring-1 ring-cranberry hover:bg-cranberry/20",
};

export function Button({
  children,
  onClick,
  tone = "primary",
  disabledReason,
  busy,
  type = "button",
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  tone?: Tone;
  /** When set, the button is grey and this reason is shown under it. */
  disabledReason?: string | null;
  busy?: boolean;
  type?: "button" | "submit";
  className?: string;
}) {
  const disabled = Boolean(disabledReason) || busy === true;
  return (
    <div className={className}>
      <button
        type={type}
        onClick={disabled ? undefined : onClick}
        disabled={disabled}
        aria-disabled={disabled}
        className={`w-full min-h-12 rounded-xl px-5 py-3 text-base font-semibold transition ${disabled ? "" : "active:scale-[0.97]"} ${disabled ? "cursor-not-allowed bg-white/10 text-white/45 ring-1 ring-white/10" : TONES[tone]}`}
      >
        {busy ? "Working…" : children}
      </button>
      {disabledReason ? <p className="mt-1.5 text-sm text-frost/70">{disabledReason}</p> : null}
    </div>
  );
}

export function LinkButton({href, children, tone = "primary", className = ""}: {href: string; children: ReactNode; tone?: Tone; className?: string}) {
  return (
    <Link href={href} className={`inline-flex min-h-12 items-center justify-center rounded-xl px-5 py-3 text-base font-semibold transition hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.97] ${TONES[tone]} ${className}`}>
      {children}
    </Link>
  );
}

export function Card({children, className = ""}: {children: ReactNode; className?: string}) {
  return <section className={`rounded-2xl bg-pine/80 p-5 ring-1 ring-white/10 backdrop-blur ${className}`}>{children}</section>;
}

export function Notice({children, tone = "info"}: {children: ReactNode; tone?: "info" | "error" | "ok" | "warn"}) {
  const c = {info: "bg-white/5 ring-white/15", error: "bg-cranberry/25 ring-cranberry", ok: "bg-pine-soft/60 ring-gold/60", warn: "bg-gold/15 ring-gold/50"}[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-xl p-3 text-sm ring-1 ${c}`}>
      {children}
    </div>
  );
}

export function Field({label, hint, children}: {label: string; hint?: ReactNode; children: ReactNode}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-frost">{label}</span>
      {children}
      {hint ? <span className="block text-xs text-frost/60">{hint}</span> : null}
    </label>
  );
}

export const inputClass = "w-full rounded-lg bg-pine-deep/80 px-3 py-2.5 text-snow ring-1 ring-white/20 placeholder:text-white/35 focus:outline-none focus:ring-2 focus:ring-gold";

export function Badge({children, tone = "pine"}: {children: ReactNode; tone?: "pine" | "gold" | "red" | "grey"}) {
  const c = {pine: "bg-pine-soft text-snow", gold: "bg-gold text-pine-deep", red: "bg-cranberry text-snow", grey: "bg-white/10 text-frost"}[tone];
  return <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${c}`}>{children}</span>;
}

export function Page({children, wide = false}: {children: ReactNode; wide?: boolean}) {
  return <main className={`relative z-10 mx-auto w-full px-4 pb-16 pt-6 ${wide ? "max-w-6xl" : "max-w-xl"}`}>{children}</main>;
}
