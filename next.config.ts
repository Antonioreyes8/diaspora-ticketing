import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  basePath: "/ticketing",
  async redirects() {
    return [{
      source: "/",
      destination: "https://thediasporaproject.org/ticketing",
      permanent: false,
      basePath: false,
    }];
  },
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
