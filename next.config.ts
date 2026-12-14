import type { NextConfig } from 'next'

const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "connect-src 'self' https: wss:",
  "media-src 'self' blob: https:",
  "worker-src 'self' blob:",
  "frame-src 'self' https://geopoepoe.com https://app.spline.design/file/40bf5dc4-4f1b-4c1f-8be7-fd672c3bf83f",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'upgrade-insecure-requests',
].join('; ')

const nextConfig: NextConfig = {
  /* config options here */
  reactStrictMode: false,
  outputFileTracingIncludes: {
    '/api/mockup/chat': ['./public/mockup/*-template.png'],
  },
  // Keep browser tests independent of an already-running local dev server.
  distDir: process.env.PLAYWRIGHT_TEST === '1' ? '.next/playwright' : '.next',
  ...(process.env.PLAYWRIGHT_TEST === '1'
    ? { devIndicators: false as const }
    : {}),
  experimental: {
    // Adding proxy must not truncate uploads below the existing action limit.
    proxyClientMaxBodySize: '35mb',
    serverActions: {
      bodySizeLimit: '35mb',
    },
  },
  // ✅ Add empty turbopack config to silence the warning
  turbopack: {
    root: process.cwd(),
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Content-Security-Policy', value: contentSecurityPolicy },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), geolocation=(self), microphone=(self)',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
        ],
      },
    ]
  },
  // Exclude server-side packages from client bundle
  webpack: (config, { isServer }) => {
    if (!isServer) {
      // Don't bundle these Node.js modules in client-side code
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
      }
    }
    return config
  },
}

export default nextConfig
