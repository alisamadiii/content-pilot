/**
 * Which OAuth redirect URIs a client may register. The connector is meant for
 * Claude.ai / ChatGPT / Gemini (plus Claude Code and the MCP Inspector on
 * loopback), so anything else is refused at registration — an open DCR
 * endpoint that accepted arbitrary redirects would hand codes to whoever asks.
 *
 * Gemini's redirect is per user and per server host
 * (`https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-<id>-<host>`);
 * Google asks servers to allow the `/r/` and `/a/` paths on its prod, sandbox
 * and test redirect hosts.
 *
 * Extra entries via MCP_EXTRA_REDIRECT_URIS (whitespace/comma separated;
 * a trailing `*` makes a prefix match).
 */
const EXACT = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
]);
const GEMINI_REDIRECT_HOST = /^oauth-redirect(-sandbox|-test)?\.googleusercontent\.com$/;
const GEMINI_PREFIXES = ['oauth-redirect', 'oauth-redirect-sandbox', 'oauth-redirect-test'].flatMap((host) => [
  `https://${host}.googleusercontent.com/r/`,
  `https://${host}.googleusercontent.com/a/`,
]);
const PREFIXES = ['https://chatgpt.com/connector/oauth/', ...GEMINI_PREFIXES];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const extraRules = (raw: string | undefined) =>
  (raw || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export const parseRedirectUri = (value: unknown): URL | null => {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    if (url.hash) return null;
    return url;
  } catch {
    return null;
  }
};

/** RFC 8252 loopback redirect (Claude Code, MCP Inspector): http on localhost, any port/path. */
export const isLoopbackRedirect = (url: URL) =>
  url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);

/** Registered by the Gemini app (Google's OAuth redirect hosts). */
export const isGeminiRedirect = (value: unknown): boolean => {
  const url = parseRedirectUri(value);
  return url !== null && url.protocol === 'https:' && GEMINI_REDIRECT_HOST.test(url.hostname);
};

/**
 * The name stored for a registering client. Google does not document the
 * `client_name` the Gemini app sends, so a client registering only Google
 * redirect URIs is shown as "Gemini" unless it already says so (the raw
 * registration stays in the client's `metadata`).
 */
export const displayClientName = (name: string | undefined, redirectUris: string[]): string | undefined => {
  if (redirectUris.length && redirectUris.every(isGeminiRedirect) && !/gemini|google/i.test(name ?? '')) {
    return 'Gemini';
  }
  return name;
};

export const isAllowedRedirectUri = (
  value: unknown,
  extra: string | undefined = process.env.MCP_EXTRA_REDIRECT_URIS
): boolean => {
  const url = parseRedirectUri(value);
  if (!url) return false;
  const text = url.href;
  if (isLoopbackRedirect(url)) return true;
  if (url.protocol !== 'https:') return false;
  if (EXACT.has(text)) return true;
  if (PREFIXES.some((prefix) => text.startsWith(prefix))) return true;
  for (const rule of extraRules(extra)) {
    if (rule.endsWith('*') ? text.startsWith(rule.slice(0, -1)) : text === rule) return true;
  }
  return false;
};

/**
 * Does the redirect_uri on /authorize or /token match one the client
 * registered? Exact string match, except loopback URIs where the port may
 * differ (RFC 8252 §7.3: the client picks an ephemeral port per flow).
 */
export const redirectUriMatches = (registered: string[], requested: string): boolean => {
  if (registered.includes(requested)) return true;
  const req = parseRedirectUri(requested);
  if (!req || !isLoopbackRedirect(req)) return false;
  return registered.some((entry) => {
    const reg = parseRedirectUri(entry);
    return (
      reg !== null &&
      isLoopbackRedirect(reg) &&
      reg.hostname === req.hostname &&
      reg.pathname === req.pathname
    );
  });
};
