import type {Metadata} from "next";
import {Card, Page} from "@/components/ui";

export const metadata: Metadata = {title: "Terms"};

export default function Terms() {
  return (
    <Page>
      <h1 className="font-display text-3xl font-bold">Terms</h1>
      <Card className="mt-6 space-y-4 text-sm leading-relaxed text-frost/90">
        <section>
          <h2 className="text-base font-semibold text-snow">For Christmas Coin holders</h2>
          <p>
            Drops are promotional giveaways run by the Christmas Coin team for Christmas Coin holders. Each drop sets a minimum balance your wallet must hold to claim. Prizes are promotional and not guaranteed, and drops may not be available everywhere.
          </p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">How a drop works</h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>Each drop has a place, a circle around it, an opening and closing time, and a fixed number of claims. First come, first served, while claims last.</li>
            <li>One claim per person per drop, and a daily limit across drops. Using VPNs, proxies, fake locations or several wallets to claim more is not allowed; such claims are refused or held and may not be paid.</li>
            <li>The team may pause, end early or cancel a drop, and may review and reject claims that look abusive.</li>
            <li>Prizes are paid to the claiming wallet on Solana, usually within minutes, but timing isn&apos;t guaranteed. Transfers on a blockchain can&apos;t be reversed: check your wallet before claiming.</li>
          </ul>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">Be safe</h2>
          <p>Only go to drops in public places you can reach safely and legally. Respect property, venues and other people. You take part at your own risk.</p>
        </section>
        <section>
          <h2 className="text-base font-semibold text-snow">Not an investment</h2>
          <p>
            Christmas Coin is not an investment and promises no return. Nothing on this site is financial advice. Prizes and tokens may lose value. You are responsible for any taxes on what you receive and for
            whether taking part is lawful where you are.
          </p>
        </section>
      </Card>
    </Page>
  );
}
