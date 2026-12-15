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
        <Providers>
          <div className="flex min-h-screen flex-col">
            <div className="flex-1">{children}</div>
            <footer className="border-t border-slate-800/80 bg-obsidian-950/95">
              <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
                <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-slate-400">
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-vault-400"
                  />
                  <span>Vault Heist · Zama FHEVM</span>
                </div>
                <p className="text-xs leading-relaxed text-slate-300 sm:text-right sm:text-sm">
                  This project is not audited, endorsed or operated by Zama. Use at your own risk.
                </p>
              </div>
            </footer>
          </div>
        </Providers>
      </body>
    </html>
  );
}
