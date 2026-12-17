import type {Metadata} from "next";
import {DropsExplorer} from "@/components/drops/drops-explorer";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Drops map", description: "Live Christmas Coin prize drops near you."};

export default function DropsPage() {
  return (
    <Page wide>
      <h1 className="flex items-center gap-3 font-display text-3xl font-bold sm:text-4xl">
        <span className="juice-live-dot" aria-hidden /> Drops map
      </h1>
      <p className="mt-1 mb-4 text-frost/80">Go to a pin while it&apos;s open and claim from your phone. For Christmas Coin holders, while claims last.</p>
      <DropsExplorer />
    </Page>
  );
}
