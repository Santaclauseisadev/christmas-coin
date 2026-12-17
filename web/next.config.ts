import type {NextConfig} from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // pg is a plain Node package: load it from node_modules on the server. web3.js is bundled, which handles its ESM-only dependencies.
  serverExternalPackages: ["pg"],
  async headers() {
    return [
      {
        // The service worker shows payout notifications; it must never be served stale.
        source: "/sw.js",
        headers: [
          {key: "Cache-Control", value: "no-cache, no-store, must-revalidate"},
          {key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'"},
        ],
      },
    ];
  },
};

export default config;
