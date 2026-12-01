import test from 'node:test';
import assert from 'node:assert/strict';
import { rpcList, fallbackFetch } from '../src/predict/rpc-fallback.mjs';

const A = 'https://a.example', B = 'https://b.example';
const fake = plan => { const calls = []; return { calls, fetchImpl: async url => { calls.push(url); const r = plan[url]; if (r instanceof Error) throw r; return { status: r }; } }; };

test('rpcList keeps order, drops blanks and duplicates, refuses mainnet and plain HTTP', () => {
  assert.deepEqual(rpcList(A, '', undefined, A, B), [A, B]);
  assert.throws(() => rpcList('https://api.mainnet-beta.solana.com'));
  assert.throws(() => rpcList('http://a.example'));
});

test('fallbackFetch stays on the primary when it answers', async () => {
  const f = fake({ [A]: 200, [B]: 200 });
  assert.equal((await fallbackFetch([A, B], { fetchImpl: f.fetchImpl })(A, {})).status, 200);
  assert.deepEqual(f.calls, [A]);
});

test('fallbackFetch moves to the backup on 429, 5xx or a network error', async () => {
  for (const failure of [429, 503, new Error('ECONNRESET')]) {
    const f = fake({ [A]: failure, [B]: 200 });
    assert.equal((await fallbackFetch([A, B], { fetchImpl: f.fetchImpl })(A, {})).status, 200);
    assert.deepEqual(f.calls, [A, B]);
  }
});

test('fallbackFetch does not retry a client error and returns the last answer when all fail', async () => {
  const f = fake({ [A]: 400, [B]: 200 });
  assert.equal((await fallbackFetch([A, B], { fetchImpl: f.fetchImpl })(A, {})).status, 400);
  const g = fake({ [A]: 503, [B]: 429 });
  assert.equal((await fallbackFetch([A, B], { fetchImpl: g.fetchImpl })(A, {})).status, 429);
});

test('Devnet-only failover checks both endpoint identities before forwarding requests', async () => {
  const { DEVNET_GENESIS } = await import('../src/predict/network.mjs');
  const calls = [];
  const urls = ['https://primary.example', 'https://wrong-chain.example', 'https://backup.example'];
  const guarded = fallbackFetch(urls, { devnetOnly: true, fetchImpl: async (url, options) => {
    const { method } = JSON.parse(options.body);
    calls.push([url, method]);
    if (method === 'getGenesisHash') return Response.json({ result: url === urls[1] ? 'other-chain' : DEVNET_GENESIS });
    return Response.json({}, { status: url === urls[0] ? 429 : 200 });
  } });
  assert.equal((await guarded(urls[0], { body: JSON.stringify({ method: 'getSlot' }) })).status, 200);
  assert.deepEqual(calls, [
    [urls[0], 'getGenesisHash'], [urls[0], 'getSlot'], [urls[1], 'getGenesisHash'],
    [urls[2], 'getGenesisHash'], [urls[2], 'getSlot']
  ]);
});
