import { copyFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = dirname(fileURLToPath(import.meta.url));
const r = (path: string) => resolve(root, path);

export default defineConfig(({ mode }) => {
  const desktop = mode !== "test" && process.env.VITEST !== "true";
  return {
    plugins: [
      react(),
      {
        name: "knowledge-sea-desktop-assets",
        closeBundle() {
          if (!desktop) return;
          copyFileSync(r("src/app/icon.svg"), r("dist-desktop/icon.svg"));
          const built = r("dist-desktop/index.desktop.html");
          if (existsSync(built)) copyFileSync(built, r("dist-desktop/index.html"));
        },
      },
    ],
    define: desktop
      ? { "process.env.NEXT_PUBLIC_LOCAL_SERVICE": JSON.stringify("1") }
      : {},
    resolve: {
      alias: desktop
        ? {
            "next/link": r("src/desktop/compat/next-link.tsx"),
            "next/navigation": r("src/desktop/compat/next-navigation.ts"),
          }
        : {},
    },
    publicDir: "public",
    build: {
      outDir: "dist-desktop",
      emptyOutDir: true,
      sourcemap: true,
      rollupOptions: { input: r("index.desktop.html") },
    },
  };
});
