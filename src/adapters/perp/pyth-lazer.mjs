/**
 * Pyth Lazer (Pyth Pro) signed price updates for Velocity's oracle.
 *
 * Velocity perp markets read Pyth Lazer oracle accounts that anyone may refresh by posting a
 * Pyth-signed update (`postPythLazerOracleUpdate`, permissionless). When a market's oracle is
 * stale (as Velocity devnet SOL-PERP has been), the AMM refuses fills. Fetching a fresh signed
 * message and posting it in the same transaction as the order makes the fill possible and gives
 * the order a current reference price.
 *
 * Needs a Pyth Lazer / Pyth Pro access token: PYTH_LAZER_TOKEN (server-side only).
 */
export const PYTH_LAZER_URL = 'https://pyth-lazer-0.dourolabs.app';

/**
 * @returns {{ messageHex: string, price: number, timestampUs: number }}
 */
export async function fetchLazerUpdate({ feedId, token, baseUrl = PYTH_LAZER_URL, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!token) throw new Error('PYTH_LAZER_TOKEN is required to refresh a stale Velocity oracle');
  if (!Number.isInteger(feedId) || feedId <= 0) throw new Error(`invalid Pyth Lazer feed id ${feedId}`);
  const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/latest_price`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      priceFeedIds: [feedId],
      properties: ['price', 'exponent'],
      formats: ['solana'],
      channel: 'fixed_rate@200ms',
      jsonBinaryEncoding: 'hex',
      parsed: true
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Pyth Lazer ${res.status}: ${body.slice(0, 160)}`);
  const json = JSON.parse(body);
  const messageHex = json?.solana?.data;
  if (typeof messageHex !== 'string' || !/^[0-9a-f]+$/i.test(messageHex)) throw new Error('Pyth Lazer response has no signed solana payload');
  const feed = (json?.parsed?.priceFeeds || []).find((f) => Number(f.priceFeedId) === feedId);
  const exponent = Number(feed?.exponent ?? -8);
  const price = Number(feed?.price) * 10 ** exponent;
  if (!(price > 0) || !Number.isFinite(price)) throw new Error(`Pyth Lazer returned no usable price for feed ${feedId}`);
  return { messageHex, price, timestampUs: Number(json?.parsed?.timestampUs || 0) };
}
