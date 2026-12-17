import type {Metadata} from "next";
import {NewDrop} from "@/components/admin/new-drop";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "New drop", robots: {index: false}};

export default function NewDropPage() {
  return (
    <Page wide>
      <NewDrop />
    </Page>
  );
}
