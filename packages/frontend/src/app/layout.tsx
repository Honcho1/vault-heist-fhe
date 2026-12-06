import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Providers } from "@/components/Providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "Vault Heist — Confidential FHE Tactical Bidding",
  description:
    "Simultaneous blind bidding on Zama FHEVM with encrypted energy, mystery vaults, zero-popup session keys, and ERC-7984 cLOOT rewards.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-obsidian-950 text-slate-100 antialiased selection:bg-vault-500/30 selection:text-vault-200">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
