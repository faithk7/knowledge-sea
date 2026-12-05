const staticExport = process.env.STATIC_EXPORT === "1";

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(staticExport ? { output: "export" } : {}),
  pageExtensions: staticExport
    ? ["static.tsx", "tsx", "ts", "jsx", "js"]
    : ["local.ts", "local.tsx", "tsx", "ts", "jsx", "js"],
  env: { NEXT_PUBLIC_LOCAL_SERVICE: staticExport ? "0" : "1" },
  trailingSlash: true,
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
