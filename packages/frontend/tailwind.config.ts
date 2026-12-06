import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/app/**/*.{ts,tsx}",
    "./src/components/**/*.{ts,tsx}",
    "./src/hooks/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        obsidian: {
          950: "#05070B",
          900: "#090D16",
          800: "#0F1624",
          700: "#172033",
        },
        cipher: {
          400: "#34D399",
          500: "#10B981",
          600: "#059669",
        },
        vault: {
          400: "#FBBF24",
          500: "#F59E0B",
          600: "#D97706",
        },
      },
      fontFamily: {
        display: ["Space Grotesk", "Inter", "system-ui", "sans-serif"],
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: [
          "JetBrains Mono",
          "Fira Code",
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Consolas",
          "monospace",
        ],
      },
      boxShadow: {
        "cipher-glow": "0 0 24px rgba(16, 185, 129, 0.22)",
        "vault-glow": "0 0 28px rgba(245, 158, 11, 0.24)",
      },
    },
  },
  plugins: [],
};

export default config;
