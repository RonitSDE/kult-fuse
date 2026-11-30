// Lists open Kalshi markets (public API, no key) so you can pick KALSHI_MARKET_TICKER.
//   npm run markets:kalshi                        SOL series by default
//   npm run markets:kalshi -- --series KXBTCD     any Kalshi series ticker(s), comma separated
//   npm run markets:kalshi -- --search 150        match words in the title or ticker
import { listKalshiMarkets } from '../src/adapters/event/kalshi-event.mjs';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const out = await listKalshiMarkets({ series: arg('series') || undefined, search: arg('search') || '', environment: process.env.KALSHI_ENV || 'production' })
  .catch((e) => { console.error(e.message); process.exit(1); });
if (!out.count) { console.log(`No open markets for ${out.series}. Try --series or --search.`); process.exit(0); }
for (const r of out.markets) console.log(`${r.title}\n  closes ${r.closes} · YES ${r.yesBid ?? '-'}/${r.yesAsk ?? '-'}\n  KALSHI_MARKET_TICKER=${r.ticker}`);
console.log(`\n${out.count} market(s). Pick one whose YES outcome implies a SOL long, with a close time after your demo.`);
