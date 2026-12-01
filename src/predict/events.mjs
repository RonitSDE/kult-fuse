// Hosted prediction events: a shareable page for one featured PREDICT market (and the vault that
// funded it). The host edits events.json before an event; nothing here touches the chain. Every
// field is validated so a typo can't put a broken link or an unverifiable rule in front of players.
import { readFile } from 'node:fs/promises';
import { isBase58 } from './attestation.mjs';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** One event, normalized, or throws with the first problem found. */
export function normalizeEvent(raw) {
  const e = raw ?? {};
  const where = `event "${e.slug ?? '?'}"`;
  if (!SLUG.test(String(e.slug ?? ''))) throw new Error(`${where}: slug must be 3–48 lowercase letters, digits or dashes`);
  if (!text(e.title, 140)) throw new Error(`${where}: title is required (max 140 characters)`);
  if (!text(e.rule, 500)) throw new Error(`${where}: rule is required (max 500 characters): state exactly how YES and NO are decided`);
  const sourceUrl = httpsUrl(e.resultSource?.url);
  if (!sourceUrl || !text(e.resultSource?.label, 60)) throw new Error(`${where}: resultSource needs a label and a public https url`);
  if (e.host != null && !text(e.host, 60)) throw new Error(`${where}: host must be at most 60 characters`);
  if (e.hostUrl != null && !httpsUrl(e.hostUrl)) throw new Error(`${where}: hostUrl must be a public https url`);
  if (e.marketPda != null && !isBase58(e.marketPda, 32)) throw new Error(`${where}: marketPda is not a valid address`);
  if (e.vaultPda != null && !isBase58(e.vaultPda, 32)) throw new Error(`${where}: vaultPda is not a valid address`);
  if (!e.marketPda && !e.vaultPda) throw new Error(`${where}: set marketPda, vaultPda or both`);
  const closesAt = Date.parse(e.closesAt);
  if (!Number.isFinite(closesAt)) throw new Error(`${where}: closesAt must be an ISO date, e.g. 2026-12-07T00:00:00Z`);
  if (e.nextEventSlug != null && !SLUG.test(String(e.nextEventSlug))) throw new Error(`${where}: nextEventSlug is not a valid slug`);
  return {
    slug: e.slug, title: e.title.trim(), rule: e.rule.trim(),
    host: e.host?.trim() || null, hostUrl: e.hostUrl ? httpsUrl(e.hostUrl) : null,
    resultSource: { label: e.resultSource.label.trim(), url: sourceUrl },
    marketPda: e.marketPda || null, vaultPda: e.vaultPda || null,
    closesAt: new Date(closesAt).toISOString(), nextEventSlug: e.nextEventSlug || null
  };
}

export function parseEvents(json) {
  const list = Array.isArray(json?.events) ? json.events : [];
  const events = list.map(normalizeEvent);
  const slugs = new Set();
  for (const e of events) {
    if (slugs.has(e.slug)) throw new Error(`events.json: duplicate slug "${e.slug}"`);
    slugs.add(e.slug);
  }
  return events;
}

/** Reads events.json (PREDICT_EVENTS_FILE), re-reading at most every few seconds so edits go live without a restart. */
export function createEventStore({ file = process.env.PREDICT_EVENTS_FILE || './events.json', ttlMs = 5000, now = Date.now } = {}) {
  let cache = null;
  async function load() {
    if (cache && now() - cache.at < ttlMs) return cache;
    let events = [], error = null;
    try { events = parseEvents(JSON.parse(await readFile(file, 'utf8'))); }
    catch (e) { error = e.code === 'ENOENT' ? null : e.message; }
    cache = { at: now(), events, error };
    if (error) console.error(`events: ${error}`);
    return cache;
  }
  return {
    async get(slug) { return (await load()).events.find(e => e.slug === slug) || null; },
    /** Events still open, soonest close first, then the most recently closed (for results). */
    async list() {
      const { events } = await load();
      const t = now();
      const open = events.filter(e => Date.parse(e.closesAt) > t).sort((a, b) => a.closesAt.localeCompare(b.closesAt));
      const closed = events.filter(e => Date.parse(e.closesAt) <= t).sort((a, b) => b.closesAt.localeCompare(a.closesAt));
      return [...open, ...closed].slice(0, 20);
    },
    async problem() { return (await load()).error; }
  };
}
