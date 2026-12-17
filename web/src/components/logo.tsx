/** The Christmas Coin logo: a decorated tree with a gold star. */
export function TreeLogo({className = "h-8 w-8"}: {className?: string}) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden>
      <path d="M32 9 L45 27 H39 L50 41 H42 L54 54 H10 L22 41 H14 L25 27 H19 Z" fill="#1d7a52" />
      <path d="M32 9 L45 27 H39 L50 41 H42 L54 54 H32 Z" fill="#15603f" />
      <rect x="28" y="54" width="8" height="6" rx="1.5" fill="#8a5a2b" />
      <path d="M24 30 Q32 35 41 29" stroke="#d9a93a" strokeWidth="2" fill="none" strokeLinecap="round" />
      <path d="M19 44 Q32 50 46 42" stroke="#d9a93a" strokeWidth="2" fill="none" strokeLinecap="round" />
      <circle className="logo-bauble" cx="27" cy="23" r="2.4" fill="#ff4d6d" />
      <circle className="logo-bauble" cx="37" cy="36" r="2.4" fill="#f3dc9b" style={{animationDelay: "0.5s"}} />
      <circle className="logo-bauble" cx="25" cy="39" r="2.4" fill="#ff4d6d" style={{animationDelay: "1s"}} />
      <circle className="logo-bauble" cx="41" cy="48" r="2.4" fill="#60a5fa" style={{animationDelay: "1.5s"}} />
      <circle className="logo-bauble" cx="21" cy="50" r="2.4" fill="#f3dc9b" style={{animationDelay: "2s"}} />
      <path className="logo-star" d="M32 2.5 L34.1 7.1 L39 7.5 L35.3 10.7 L36.4 15.5 L32 13 L27.6 15.5 L28.7 10.7 L25 7.5 L29.9 7.1 Z" fill="#f3c84b" stroke="#d9a93a" strokeWidth="0.8" />
    </svg>
  );
}
