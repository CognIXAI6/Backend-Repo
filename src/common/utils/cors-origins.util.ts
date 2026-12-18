/**
 * Browser origins the API accepts: local dev, FRONTEND_URL with and without
 * "www.", and any extra origins in CORS_EXTRA_ORIGINS (comma separated, e.g.
 * a marketing site on another host).
 */
export function buildAllowedOrigins(frontendUrl: string | undefined, extra = process.env.CORS_EXTRA_ORIGINS): string[] {
  const url = (frontendUrl ?? '').replace(/\/+$/, '');
  const www = url
    ? url.startsWith('https://www.')
      ? url.replace('https://www.', 'https://')
      : url.replace('https://', 'https://www.')
    : '';
  const extras = (extra ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return [...new Set(['http://localhost:3000', 'http://localhost:3001', url, www, ...extras].filter(Boolean))];
}
