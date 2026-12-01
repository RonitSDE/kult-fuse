import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Connection, PublicKey } from '@solana/web3.js';
import { assertDevnet } from '../src/predict/network.mjs';
import { httpsUrl, isFuseHomepage, validateLifecycleInput, verifyLifecycle } from '../src/predict/lifecycle-proof.mjs';
import { rpcList, connectionConfig } from '../src/predict/rpc-fallback.mjs';
import { DEVNET_MUSDC, PROGRAM_ID, RPC_DEFAULT } from '../src/predict/policy.mjs';

const requirePredict = createRequire(new URL('../apps/predict/package.json', import.meta.url));
const program = new PublicKey(PROGRAM_ID);
const mint = new PublicKey(DEVNET_MUSDC);
const fail = message => { throw new Error(message); };

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) fail(`${url.pathname} returned HTTP ${response.status}`);
  return response.json();
}
async function main() {
  const origin = httpsUrl(process.env.PUBLIC_URL, 'PUBLIC_URL');
  const video = httpsUrl(process.env.PREDICT_VIDEO_URL, 'PREDICT_VIDEO_URL');
  const sha = process.env.BUILD_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) fail('Set BUILD_SHA to the deployed Git commit');
  const file = process.env.PREDICT_LIFECYCLE_INPUT;
  if (!file) fail('Set PREDICT_LIFECYCLE_INPUT to the signed lifecycle evidence JSON');
  const input = JSON.parse(await readFile(file, 'utf8'));
  validateLifecycleInput(input);

  const [config, stats] = await Promise.all([
    getJson(new URL('/api/predict/config', origin)), getJson(new URL('/api/predict/stats', origin))
  ]);
  if (config.buildSha !== sha || config.network !== 'devnet' || config.programId !== PROGRAM_ID ||
      config.collateralMint !== DEVNET_MUSDC || config.scoringCommitment !== 'finalized' ||
      config.attribution !== 'FUSE_API_ATTESTED') fail('Deployed build or proof configuration mismatch');
  const [home, videoResult] = await Promise.all([
    fetch(origin, { signal: AbortSignal.timeout(10000) }),
    fetch(video, { signal: AbortSignal.timeout(10000) })
  ]);
  const homeHtml = (await home.text()).slice(0, 200_000);
  await videoResult.body?.cancel();
  if (!home.ok || !isFuseHomepage(homeHtml)) fail('PUBLIC_URL does not serve the Fuse Prediction Arena (fuse-app marker missing)');
  if (!videoResult.ok) fail('Demo video URL is unavailable');

  const urls = rpcList(process.env.PREDICT_DEVNET_RPC || RPC_DEFAULT,
    process.env.PREDICT_DEVNET_RPC_FALLBACK, process.env.SOLANA_RPC_FALLBACK_URL);
  const connection = new Connection(urls[0], connectionConfig(urls, {
    commitment: 'finalized', devnetOnly: true
  }));
  await assertDevnet(connection);
  const { PmAmmClient } = requirePredict('@pm-amm/sdk');
  const client = PmAmmClient.readOnly(connection, program, mint);
  const lifecycle = await verifyLifecycle({
    input, stats,
    fetchVault: address => client.fetchVault(new PublicKey(address)),
    fetchMarket: address => client.fetchMarket(new PublicKey(address)),
    lookup: signature => connection.getParsedTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
    receiptFor: signature => getJson(new URL(`/api/predict/receipts/${signature}`, origin))
  });
  const proof = {
    schema: 'kult-fuse-devnet-lifecycle-v2', buildSha: sha, network: 'devnet', programId: PROGRAM_ID,
    collateralMint: DEVNET_MUSDC, publicUrl: origin.href, videoUrl: video.href,
    verifiedAt: new Date().toISOString(), ...lifecycle
  };
  const output = process.env.PREDICT_PROOFS_OUT || 'predict-proofs.json';
  await writeFile(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  console.log(`SUBMISSION EVIDENCE PASSED — ${proof.receipts.length} finalized lifecycle transactions. Wrote ${output}.`);
  console.log('Wallet counts measure distinct addresses. Tester independence and video content require human review.');
}

main().catch(error => {
  console.error('SUBMISSION EVIDENCE NO-GO — ' + error.message);
  process.exitCode = 1;
});
