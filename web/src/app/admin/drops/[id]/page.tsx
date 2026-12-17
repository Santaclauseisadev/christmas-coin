import type {Metadata} from "next";
import {ManageDrop} from "@/components/admin/manage";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Manage drop", robots: {index: false}};

export default async function ManagePage({params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  return (
    <Page wide>
      <ManageDrop id={id} />
    </Page>
  );
}
