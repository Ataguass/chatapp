import type { NextConfig } from "next";
import { resolve } from "node:path";

const nextConfig: NextConfig = {
  agentRules: false,
  devIndicators: false,
  poweredByHeader: false,
  output: "standalone",
  outputFileTracingRoot: resolve(process.cwd(), "../.."),
  async rewrites() {
    // The beta reverse proxy handles Socket.IO in production.
    if (process.env.NODE_ENV !== "development") return [];
    const apiUrl = (process.env.MESSAGING_API_URL ?? "http://127.0.0.1:4080").replace(/\/$/, "");
    return [{ source: "/socket.io", destination: apiUrl + "/socket.io/" }];
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "no-referrer" },
      ],
    }];
  },
};

export default nextConfig;
