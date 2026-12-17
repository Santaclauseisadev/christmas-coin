import type {Metadata} from "next";
import {Card, Page} from "@/components/ui";

export const metadata: Metadata = {title: "Privacy"};

export default function Privacy() {
  return (
    <Page>
      <h1 className="font-display text-3xl font-bold">Privacy</h1>
      <p className="mt-2 text-frost/80">What we collect when you claim a drop, why, and for how long.</p>
      <Card className="mt-6 space-y-4 text-sm leading-relaxed text-frost/90">
        <section>
          <h2 className="text-base font-semibold text-snow">Browsing the map</h2>
          <p>Looking at drops stores nothing about you. &quot;Near me&quot; uses your location in your browser only, to sort the list.</p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">When you claim</h2>
          <p>To stop people claiming from somewhere else, each claim attempt records:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            <li>three precise location readings from your phone, and their distance from the drop;</li>
            <li>your IP address (and a keyed hash of it), its country, rough location and network, checked with a VPN and proxy detection service;</li>
            <li>your wallet address, proved by a signed sign-in message (no transaction, no cost);</li>
            <li>if you choose to use one, your phone&apos;s passkey id (the key itself never leaves your phone);</li>
            <li>the time and whether the claim was accepted, and why not if refused.</li>
          </ul>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">How long</h2>
          <p>
            After 30 days, the IP address, its hash, the raw location readings and the IP location are deleted from every attempt; only whether you were inside the circle and a rough distance band remain. For a
            successful claim we keep the wallet, the network, a location rounded to about 100 m (for the team&apos;s map of the drop) and the payout record. Payouts are public on the Solana blockchain anyway.
          </p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">Sleigh drops</h2>
          <p>
            When you ask for a sleigh drop, we store your wallet, your verified X account (if any), the spot we picked, where you started rounded to about 100 m, and the location readings your page
            sends every 25 seconds while you walk there (only while the page is open). They are used to check the walk and the claim. The walk readings are deleted after 30 days. To find safe
            spots we ask OpenStreetMap&apos;s Overpass service about a grid square of about 1 km around you, never your exact position.
          </p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">Notifications</h2>
          <p>If you ask to be pinged when your prize lands, we store your browser&apos;s push subscription with your wallet address until it stops working or you turn it off.</p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">Who sees it</h2>
          <p>
            Only the Christmas Coin team, to run and review drops. We use an IP intelligence service to check networks and OpenStreetMap to look up places when the team sets up a drop. We don&apos;t sell data or use
            it for advertising.
          </p>
        </section>
      </Card>
    </Page>
  );
}
