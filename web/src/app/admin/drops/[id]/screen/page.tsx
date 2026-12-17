import type {Metadata} from "next";
import {CodeScreen} from "@/components/admin/code-screen";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Code screen", robots: {index: false}};

export default async function ScreenPage({params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  return (
    <Page wide>
      <CodeScreen id={id} />
    </Page>
  );
}
