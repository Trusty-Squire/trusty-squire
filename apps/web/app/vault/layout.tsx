import type { Metadata } from "next";
import { connection } from "next/server";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default async function VaultLayout({ children }: { children: React.ReactNode }) {
  // Dynamic rendering enables per-request CSP nonces from proxy.ts across all
  // /vault console and approval routes.
  await connection();
  return children;
}
