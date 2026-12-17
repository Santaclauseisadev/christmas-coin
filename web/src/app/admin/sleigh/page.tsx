import type {Metadata} from "next";
import {SleighAdmin} from "@/components/admin/sleigh-admin";
import {Page} from "@/components/ui";

export const metadata: Metadata = {title: "Sleigh drops", robots: {index: false}};

export default function SleighAdminPage() {
  return (
    <Page wide>
      <SleighAdmin />
    </Page>
  );
}
