import { DriverPerpAdapter } from './driver-perp.mjs';
import { VelocityPerpAdapter } from './velocity-perp.mjs';

export function velocityOptions(env = process.env) {
  return {
    env: env.VELOCITY_ENV || env.SOLANA_CLUSTER || 'devnet',
    allowMainnetOrders: env.FUSE_ALLOW_MAINNET_ORDERS === 'I_ACKNOWLEDGE_REAL_FUNDS',
    rpcUrl: env.VELOCITY_RPC_URL || env.SOLANA_RPC_URL,
    privateKeyJson: env.VELOCITY_PRIVATE_KEY_JSON,
    marketIndex: Number(env.VELOCITY_MARKET_INDEX || 0),
    subAccountId: Number(env.VELOCITY_SUBACCOUNT_ID || 0),
    symbol: env.PERP_SYMBOL || 'SOL-PERP',
    minOrderUsd: Number(env.VELOCITY_MIN_ORDER_USD || 1),
    maxSlippageBps: Number(env.VELOCITY_MAX_SLIPPAGE_BPS || env.PERP_MAX_SLIPPAGE_BPS || 50),
    fillTimeoutMs: Number(env.VELOCITY_FILL_TIMEOUT_MS || 20000),
    // Refreshes Velocity's Pyth Lazer oracle in each order tx (needed while the devnet feed is stale).
    pythLazerToken: env.PYTH_LAZER_TOKEN || '',
    pythLazerUrl: env.PYTH_LAZER_URL || undefined
  };
}

export async function makePerpAdapter(env = process.env) {
  const mode = (env.PERP_ADAPTER || 'velocity').toLowerCase();
  if (mode === 'paper') throw new Error('PERP_ADAPTER=paper is not available for the live worker');
  if (mode === 'driver') return new DriverPerpAdapter({ baseUrl: env.PERP_DRIVER_URL, token: env.PERP_DRIVER_TOKEN, symbol: env.PERP_SYMBOL || 'SOL-PERP' });
  if (mode === 'velocity') return new VelocityPerpAdapter(velocityOptions(env)).init();
  if (mode === 'sim') {
    // Devnet stand-in while no Solana perp venue keeps a working devnet. Labelled SIMULATED everywhere.
    if ((env.SOLANA_CLUSTER || 'devnet') !== 'devnet') throw new Error('PERP_ADAPTER=sim is devnet only; use PERP_ADAPTER=velocity on mainnet');
    const { SimPerpAdapter } = await import('./sim-perp.mjs');
    return new SimPerpAdapter({
      dataDir: env.DATA_DIR || './.data',
      rpcUrl: env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
      priceRpcUrl: env.SIM_PRICE_RPC_URL || undefined,
      privateKeyJson: env.SIM_VENUE_PRIVATE_KEY_JSON || env.VELOCITY_PRIVATE_KEY_JSON,
      symbol: env.PERP_SYMBOL || 'SOL-PERP',
      maxSlippageBps: Number(env.PERP_MAX_SLIPPAGE_BPS || 50),
      minOrderUsd: Number(env.VELOCITY_MIN_ORDER_USD || 1),
      collateralUsd: Number(env.SIM_COLLATERAL_USD || 25)
    }).init();
  }
  if (mode === 'drift' || mode === 'flash') throw new Error(`PERP_ADAPTER=${mode} is retired: Drift was replaced by Velocity and Flash Trade shut down. Use PERP_ADAPTER=velocity`);
  throw new Error(`unsupported PERP_ADAPTER=${mode}`);
}
