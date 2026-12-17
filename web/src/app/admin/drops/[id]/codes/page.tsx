import type {Metadata} from "next";
import {CodeSheet} from "@/components/admin/code-sheet";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Code cards", robots: {index: false}};

export default async function CodesPage({params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  return (
    <Page wide>
      <CodeSheet id={id} />
    </Page>
  );
}
