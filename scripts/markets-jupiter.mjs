// Lists open Jupiter prediction markets so you can pick JUPITER_MARKET_ID (and JUPITER_EVENT_ID).
//   npm run markets:jupiter                         crypto / sol by default
//   npm run markets:jupiter -- --search "above"     match words in the title or id
//   npm run markets:jupiter -- --subcategory btc    another subcategory
import { listJupiterMarkets } from '../src/adapters/event/jupiter-event.mjs';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const out = await listJupiterMarkets({ subcategory: arg('subcategory') ?? 'sol', search: arg('search') || '', apiKey: process.env.JUPITER_API_KEY })
  .catch((e) => { console.error(e.message); process.exit(1); });
if (!out.count) { console.log('No open markets. Try --subcategory or --search.'); process.exit(0); }
for (const r of out.markets) console.log(`${r.title}\n  closes ${r.closes} · YES ${r.yesBid ?? '-'}/${r.yesAsk ?? '-'} · ${r.provider}\n  JUPITER_EVENT_ID=${r.eventId} JUPITER_MARKET_ID=${r.marketId}`);
console.log(`\n${out.count} market(s). Pick one whose YES outcome implies a SOL long, with a close time after your demo.`);
