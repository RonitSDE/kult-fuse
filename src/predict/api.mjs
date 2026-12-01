import { readFile, stat } from 'node:fs/promises';
import { createDefaultPredictRegistry, predictPublicConfig } from './registry.mjs';
import { isBase58 } from './attestation.mjs';
import { createEventStore } from './events.mjs';
import { createVerifyLimiter, createClientLimiter, clientKey } from '../http/verify-limiter.mjs';

const MAX_BODY = 2048;
// Several traders can review and verify at once. Attestation is pure HMAC work (no RPC), so it
// gets the larger allowance; it is the call that blocks a trade when refused.
const verifyLimiter = createVerifyLimiter({ maxPerMinute: 600, maxConcurrent: 6 });
const attestLimiter = createVerifyLimiter({ maxPerMinute: 600, maxConcurrent: 16 });
// Per-client caps sit under the global ones. A venue on one shared IP still fits: 240 calls a minute
// covers dozens of people trading, and the reads (stats, standings) have their own cap.
const clientWrites = createClientLimiter({ maxPerMinute: Number(process.env.PREDICT_CLIENT_WRITES_PER_MIN || 240) });
const clientReads = createClientLimiter({ maxPerMinute: Number(process.env.PREDICT_CLIENT_READS_PER_MIN || 600) });
const standingsCache = new Map(); // marketPda -> { at, body }
const eventStore = createEventStore();
let registryPromise;

function respond(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json' ||
      Number(req.headers['content-length']) > MAX_BODY || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new Error('Expected a small same-origin JSON request');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new Error('Request body exceeds limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function handlePredictApi(req, res, url) {
  const route = url.pathname;
  if (!route.startsWith('/api/predict/')) return false;
  if (req.method === 'GET' && route === '/api/predict/config') {
    respond(res, 200, predictPublicConfig);
    return true;
  }
  const verify = req.method === 'POST' && route === '/api/predict/verify';
  const attest = req.method === 'POST' && route === '/api/predict/attest';
  const limiter = verify ? verifyLimiter : attest ? attestLimiter : null;
  if (!(limiter ? clientWrites : clientReads).allow(clientKey(req))) {
    res.setHeader('retry-after', '10');
    respond(res, 429, { error: 'Too many requests from this connection. Retry shortly.' });
    return true;
  }
  if (limiter && !limiter.acquire()) {
    res.setHeader('retry-after', '5');
    respond(res, 429, { error: 'Verifier busy. Retry shortly.' });
    return true;
  }
  try {
    let body;
    if (limiter) {
      try { body = await readBody(req); }
      catch { respond(res, 400, { error: 'Invalid JSON request' }); return true; }
    }
    // Events are host configuration, not chain reads: served before any RPC work.
    if (req.method === 'GET' && route === '/api/predict/events') {
      respond(res, 200, { events: await eventStore.list() });
      return true;
    }
    if (req.method === 'GET' && route === '/api/predict/event') {
      const slug = url.searchParams.get('slug') ?? '';
      const event = /^[a-z0-9-]{3,48}$/.test(slug) ? await eventStore.get(slug) : null;
      respond(res, event ? 200 : 404, event ? { event } : { error: 'Event not found' });
      return true;
    }
    if (req.method === 'GET' && route === '/api/predict/standings' && !isBase58(url.searchParams.get('market') ?? '', 32)) {
      respond(res, 400, { error: 'Expected ?market=<market address>' });
      return true;
    }
    registryPromise ??= createDefaultPredictRegistry().catch(error => {
      registryPromise = null;
      throw error;
    });
    const registry = await registryPromise;
    if (req.method === 'GET' && route === '/api/predict/ready') {
      await registry.ready();
      respond(res, 200, { ready: true, network: 'devnet' });
    } else if (req.method === 'GET' && route === '/api/predict/stats') {
      respond(res, 200, { ...(await registry.stats()), pendingFinality: await registry.pendingCount() });
    } else if (req.method === 'GET' && route === '/api/predict/lifecycle') {
      const file = process.env.PREDICT_LIFECYCLE_FILE;
      const info = file && await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const proof = info?.isFile() && info.size < 64_000 ? JSON.parse(await readFile(file, 'utf8')) : null;
      const current = ['kult-fuse-devnet-lifecycle-v1', 'kult-fuse-devnet-lifecycle-v2'].includes(proof?.schema) && proof.network === 'devnet' &&
        proof.programId === predictPublicConfig.programId && predictPublicConfig.buildSha &&
        proof.buildSha === predictPublicConfig.buildSha;
      respond(res, current ? 200 : 404, current ? proof : { error: 'Lifecycle proof pending' });
    } else if (req.method === 'GET' && route === '/api/predict/standings') {
      const marketPda = url.searchParams.get('market') ?? '';
      {
        // Short cache: standings change only when a swap finalizes, and the receipts file is read whole.
        let hit = standingsCache.get(marketPda);
        if (!hit || Date.now() - hit.at > 3000) {
          hit = { at: Date.now(), body: { marketPda, network: 'devnet', unit: 'mUSDC', basis: 'FINALIZED_FUSE_ATTESTED_SWAPS',
            positions: await registry.standings(marketPda) } };
          if (standingsCache.size > 200) standingsCache.clear();
          standingsCache.set(marketPda, hit);
        }
        respond(res, 200, hit.body);
      }
    } else if (req.method === 'GET' && route.startsWith('/api/predict/receipts/')) {
      const signature = route.slice('/api/predict/receipts/'.length);
      const receipt = isBase58(signature, 64) && await registry.receipt(signature);
      respond(res, receipt ? 200 : 404, receipt || { error: 'No finalized receipt' });
    } else if (attest) {
      try { respond(res, 200, { memo: registry.attest(body) }); }
      catch { respond(res, 400, { error: 'Invalid trade review parameters' }); }
    } else if (verify) {
      const result = await registry.record(body);
      const status = result.verified ? 200 : ['confirmed', 'pending'].includes(result.state) ? 202 : 422;
      respond(res, status, result);
    } else {
      respond(res, 404, { error: 'Unknown PREDICT route' });
    }
  } catch {
    respond(res, 503, { error: 'PREDICT verification temporarily unavailable' });
  } finally {
    limiter?.release();
  }
  return true;
}

// Background finality: swaps queued before finality are finalized by the server, so a trade counts
// even if its tab closed. No-op until the attestation key is configured.
export function startPredictReconciler({ everyMs = Number(process.env.PREDICT_RECONCILE_MS || 10_000) } = {}) {
  if (!/^[a-f0-9]{64}$/i.test(process.env.PREDICT_ATTESTATION_KEY ?? '') || !(everyMs > 0)) return null;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      registryPromise ??= createDefaultPredictRegistry().catch(error => { registryPromise = null; throw error; });
      const result = await (await registryPromise).sweep();
      if (result.finalized) console.log(`predict reconciler: ${result.finalized} swap(s) finalized in the background`);
    } catch { /* RPC outage: queued swaps stay queued */ }
    finally { running = false; }
  }, everyMs);
  timer.unref();
  return timer;
}
