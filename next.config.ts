import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  async rewrites() {
    // OAuth discovery for the MCP connector (Claude.ai / ChatGPT). Rewrites
    // rather than an app/.well-known folder so the dot-directory never has to
    // survive the standalone build.
    return [
      {
        source: '/.well-known/oauth-authorization-server',
        destination: '/api/mcp/oauth/metadata',
      },
      {
        source: '/.well-known/oauth-protected-resource',
        destination: '/api/mcp/oauth/resource',
      },
      {
        source: '/.well-known/oauth-protected-resource/api/mcp',
        destination: '/api/mcp/oauth/resource',
      },
    ];
  },
};

export default nextConfig;
