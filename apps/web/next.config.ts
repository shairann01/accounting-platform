import type { NextConfig } from "next";
const config: NextConfig = {
  transpilePackages: ["@lumina/engine"],
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  // The engine uses Node-style ".js" specifiers for its TypeScript files; map them back to ".ts".
  webpack: (cfg) => {
    cfg.resolve.extensionAlias = { ".js": [".ts", ".js"] };
    return cfg;
  },
};
export default config;
