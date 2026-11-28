import type { Context, MiddlewareHandler } from 'hono';

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** Host header without its port and without IPv6 brackets. */
export function hostName(hostHeader: string | undefined): string {
  const raw = (hostHeader ?? '').trim().toLowerCase();
  if (raw === '') return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end === -1 ? raw : raw.slice(1, end);
  }
  return raw.split(':')[0];
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

const SIMPLE_REQUEST_TYPES = [
  'text/plain',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
];

/**
 * The console can start bypassPermissions sessions and move git branches, so it
 * must not be drivable from another origin. Rejects foreign Host headers (DNS
 * rebinding), cross-site writes (CSRF) and the body types a cross-site form can
 * send without a CORS preflight.
 */
export function securityMiddleware(allowedHosts: string[] = []): MiddlewareHandler {
  const hosts = new Set([...LOOPBACK_HOSTS, ...allowedHosts.map((host) => host.toLowerCase())]);
  return async (c: Context, next) => {
    // Real requests always carry Host; app.request() in tests does not, so fall back
    // to the request URL's authority.
    const hostHeader = c.req.header('host') ?? hostOf(c.req.url);
    const host = hostName(hostHeader);
    if (host === '' || !hosts.has(host)) return c.text('forbidden host', 403);

    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      if (c.req.header('sec-fetch-site') === 'cross-site') return c.text('forbidden origin', 403);
      const origin = c.req.header('origin');
      if (origin) {
        const originHost = hostOf(origin);
        if (!hosts.has(originHost) || originHost !== host) {
          return c.text('forbidden origin', 403);
        }
      }
      const type = (c.req.header('content-type') ?? '').toLowerCase();
      if (SIMPLE_REQUEST_TYPES.some((simple) => type.startsWith(simple))) {
        return c.text('unsupported content type', 415);
      }
    }
    return next();
  };
}
