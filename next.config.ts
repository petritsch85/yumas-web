import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  turbopack: {
    root: path.resolve(__dirname),
  },
  serverExternalPackages: ['web-push', '@react-pdf/renderer', 'mupdf'],
  /* mupdf loads its WebAssembly from beside itself at run time, which file tracing does not see. */
  outputFileTracingIncludes: { '/api/**': ['./node_modules/mupdf/dist/**'] },
};

export default nextConfig;
