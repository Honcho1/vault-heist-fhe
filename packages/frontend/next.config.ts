import type { NextConfig } from "next";

function extractSafeOrigin(rawUrl?: string): string | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      // Return scheme + host + port ONLY; never embed API keys or pathnames in CSP headers.
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function buildReportOnlyCsp(): string {
  const rawChainEnv = (process.env.NEXT_PUBLIC_CHAIN_ENV ?? "sepolia")
    .trim()
    .toLowerCase();
  const isLocalMode =
    ["hardhat", "localhost", "local"].includes(rawChainEnv) ||
    process.env.NODE_ENV !== "production";

  const connectOrigins = new Set<string>([
    "'self'",
    "https://ethereum-sepolia-rpc.publicnode.com",
    "https://relayer.testnet.zama.org",
    "wss://relay.walletconnect.org",
    "wss://relay.walletconnect.com",
    "https://relay.walletconnect.org",
    "https://relay.walletconnect.com",
    "https://verify.walletconnect.org",
    "https://verify.walletconnect.com",
    "https://explorer-api.walletconnect.com",
    "https://pulse.walletconnect.org",
    "https://echo.walletconnect.com",
    "https://api.web3modal.org",
    "https://api.web3modal.com",
  ]);

  const sepoliaRpcOrigin = extractSafeOrigin(
    process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL
  );
  if (sepoliaRpcOrigin) {
    connectOrigins.add(sepoliaRpcOrigin);
  }

  if (isLocalMode) {
    connectOrigins.add("http://127.0.0.1:8545");
    connectOrigins.add("http://localhost:8545");
    const hardhatRpcOrigin = extractSafeOrigin(
      process.env.NEXT_PUBLIC_HARDHAT_RPC_URL
    );
    if (hardhatRpcOrigin) {
      connectOrigins.add(hardhatRpcOrigin);
    }
  }

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    // Next.js App Router static hydration currently emits inline scripts; promote to nonce-based CSP post-preview.
    // 'wasm-unsafe-eval' is required for Zama FHEVM TFHE/KMS WebAssembly compilation (never 'unsafe-eval').
    "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    `connect-src ${Array.from(connectOrigins).join(" ")}`,
    "img-src 'self' data: blob: https://explorer-api.walletconnect.com https://walletconnect.org https://walletconnect.com https://avatars.githubusercontent.com",
    "font-src 'self' data:",
    "frame-src 'self' https://verify.walletconnect.org https://verify.walletconnect.com https://secure.walletconnect.org",
  ];

  return directives.join("; ");
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          {
            key: "Cross-Origin-Embedder-Policy",
            value: "require-corp",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
          },
          {
            key: "Content-Security-Policy-Report-Only",
            value: buildReportOnlyCsp(),
          },
        ],
      },
    ];
  },
  webpack: (config, { isServer }) => {
    config.externals.push("pino-pretty", "lokijs", "encoding");

    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
      ...(isServer
        ? {}
        : {
            crypto: false,
            stream: false,
            path: false,
          }),
      "@react-native-async-storage/async-storage": false,
      "@x402/core/client": false,
      "@x402/evm": false,
      "@x402/evm/exact/client": false,
      "@x402/evm/upto/client": false,
      "@x402/svm/exact/client": false,
      "@x402/extensions": false,
    };

    config.experiments = {
      ...config.experiments,
      asyncWebAssembly: true,
      layers: true,
    };

    return config;
  },
};

export default nextConfig;
