import type {Metadata} from "next";
import {ClaimFlow} from "@/components/drops/claim-flow";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Claim a drop", robots: {index: false}};

export default async function DropPage({params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  return (
    <Page>
      <ClaimFlow id={id} />
    </Page>
  );
}
