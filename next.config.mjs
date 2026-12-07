const staticExport = process.env.STATIC_EXPORT === "1";
const distDir = process.env.NEXT_BUILD_DIST;

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(distDir ? { distDir } : {}),
  ...(staticExport ? { output: "export" } : {}),
  pageExtensions: staticExport
    ? ["static.tsx", "tsx", "ts", "jsx", "js"]
    : ["local.ts", "local.tsx", "tsx", "ts", "jsx", "js"],
  env: { NEXT_PUBLIC_LOCAL_SERVICE: staticExport ? "0" : "1" },
  trailingSlash: true,
  experimental: { mcpServer: false },
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
