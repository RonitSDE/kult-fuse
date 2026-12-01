import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeEvent, parseEvents, createEventStore } from '../src/predict/events.mjs';

const PDA = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
const base = { slug: 'sol-above-200', title: 'Will SOL close above $200 on Sunday?', rule: 'YES if the Pyth SOL/USD price at 00:00 UTC Sunday is above $200.00; otherwise NO.',
  resultSource: { label: 'Pyth SOL/USD', url: 'https://www.pyth.network/price-feeds/crypto-sol-usd' }, marketPda: PDA, closesAt: '2026-12-07T00:00:00Z' };

test('events: a complete event normalizes', () => {
  const e = normalizeEvent({ ...base, host: ' Builders ', hostUrl: 'https://discord.com' });
  assert.equal(e.host, 'Builders'); assert.equal(e.closesAt, '2026-12-07T00:00:00.000Z'); assert.equal(e.vaultPda, null);
});

test('events: unsafe or unverifiable configuration is refused', () => {
  for (const [patch, why] of [
    [{ slug: '../etc' }, /slug/], [{ slug: 'A' }, /slug/],
    [{ title: '' }, /title/], [{ rule: 'x'.repeat(501) }, /rule/],
    [{ resultSource: { label: 'Pyth', url: 'javascript:alert(1)' } }, /resultSource/],
    [{ resultSource: { label: 'Pyth', url: 'http://insecure.example' } }, /resultSource/],
    [{ resultSource: { label: 'Pyth', url: 'https://user:pw@x.example' } }, /resultSource/],
    [{ hostUrl: 'data:text/html,hi' }, /hostUrl/],
    [{ marketPda: 'not-an-address' }, /marketPda/],
    [{ marketPda: undefined }, /set marketPda, vaultPda or both/],
    [{ closesAt: 'next sunday' }, /closesAt/]
  ]) assert.throws(() => normalizeEvent({ ...base, ...patch }), why);
  assert.throws(() => parseEvents({ events: [base, base] }), /duplicate slug/);
});

test('events: open events first by close time, then the most recently closed; edits go live without a restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fuse-events-'));
  const file = path.join(dir, 'events.json');
  let now = Date.parse('2026-12-05T00:00:00Z');
  const ev = (slug, closesAt) => ({ ...base, slug, closesAt });
  await writeFile(file, JSON.stringify({ events: [ev('later', '2026-12-09T00:00:00Z'), ev('past', '2026-12-01T00:00:00Z'), ev('soon', '2026-12-06T00:00:00Z')] }));
  const store = createEventStore({ file, ttlMs: 0, now: () => now });
  assert.deepEqual((await store.list()).map(e => e.slug), ['soon', 'later', 'past']);
  assert.equal((await store.get('soon')).title, base.title);
  assert.equal(await store.get('missing'), null);
  await writeFile(file, JSON.stringify({ events: [{ ...base, slug: 'broken', marketPda: 'nope' }] }));
  assert.deepEqual(await store.list(), [], 'a broken file serves no events rather than a broken one');
  assert.match(await store.problem(), /marketPda/);
  const none = createEventStore({ file: path.join(dir, 'absent.json'), ttlMs: 0 });
  assert.deepEqual(await none.list(), []); assert.equal(await none.problem(), null);
});

test('events: the shipped example file is valid once its placeholders are filled', async () => {
  const { readFile } = await import('node:fs/promises');
  const example = JSON.parse(await readFile(new URL('../docs/events.example.json', import.meta.url), 'utf8'));
  example.events[0].vaultPda = PDA; example.events[0].marketPda = PDA;
  assert.equal(parseEvents(example).length, 1);
  assert.deepEqual(parseEvents(JSON.parse(await readFile(new URL('../events.json', import.meta.url), 'utf8'))), []);
});
