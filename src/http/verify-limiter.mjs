// One global per-minute budget plus a cap on operations in flight. Do not trust X-Forwarded-For
// unless the ingress sanitizes it. This protects expensive RPC verification from both spoofed-IP
// rotation and concurrent floods. The default (one in flight) suits the costly public verifier;
// the PREDICT routes allow a few at once so simultaneous traders are not turned away.
export function createVerifyLimiter({ maxPerMinute = 6, maxConcurrent = 1, windowMs = 60000, clock = Date.now } = {}) {
  let windowStart = clock();
  let requests = 0;
  let active = 0;
  return {
    acquire() {
      const now = clock();
      if (now - windowStart >= windowMs) { windowStart = now; requests = 0; }
      if (active >= maxConcurrent || requests >= maxPerMinute) return false;
      active += 1;
      requests += 1;
      return true;
    },
    release() { active = Math.max(0, active - 1); }
  };
}

// Per-client budget on top of the global one, so a single client can't use up the global
// allowance during a live session. Memory is bounded: the table resets each window.
export function createClientLimiter({ maxPerMinute = 240, windowMs = 60000, maxClients = 20000, clock = Date.now } = {}) {
  let windowStart = clock();
  let counts = new Map();
  return {
    allow(key) {
      if (key == null) return true; // client unknown: only the global limits apply
      const now = clock();
      if (now - windowStart >= windowMs || counts.size > maxClients) { windowStart = now; counts = new Map(); }
      const used = counts.get(key) ?? 0;
      if (used >= maxPerMinute) return false;
      counts.set(key, used + 1);
      return true;
    }
  };
}

const PRIVATE = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^127\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^::1$/, /^f[cd][0-9a-f]{2}:/i, /^fe80:/i, /^unknown$/];
export const isPrivateAddress = (ip) => { const a = String(ip ?? '').replace(/^::ffff:/, ''); return !a || PRIVATE.some(r => r.test(a)); };

/**
 * Who is calling, for per-client limits. Returns null when it can't be known safely.
 *   TRUST_PROXY unset      socket address; a private one means an unconfigured proxy is in front, so null
 *   TRUST_PROXY=cloudflare True-Client-IP / CF-Connecting-IP (set by Cloudflare, e.g. on Render)
 *   TRUST_PROXY=1          X-Forwarded-For read right to left, skipping private proxy hops
 * Client-supplied X-Forwarded-For entries to the left of the first public hop are never used.
 */
export function clientKey(req, mode = process.env.TRUST_PROXY ?? '') {
  const socket = req.socket?.remoteAddress ?? null;
  if (mode === 'cloudflare') {
    const ip = String(req.headers['true-client-ip'] ?? req.headers['cf-connecting-ip'] ?? '').trim();
    return ip || null;
  }
  if (mode === '1' || mode === true) {
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) if (!isPrivateAddress(hops[i])) return hops[i];
    return isPrivateAddress(socket) ? null : socket;
  }
  return isPrivateAddress(socket) ? null : socket;
}
