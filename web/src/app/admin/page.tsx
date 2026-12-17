import type {Metadata} from "next";
import {Desk} from "@/components/admin/desk";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Admin desk", robots: {index: false}};

export default function AdminPage() {
  return (
    <Page wide>
      <Desk />
    </Page>
  );
}
