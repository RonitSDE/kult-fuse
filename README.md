# KULT Fuse — PREDICT Prediction Arena

**A community funds a prediction market together, takes opposite views on it, and can check every step on Solana, from the opening price to the payout.**

Built on the [$PREDICT pm-AMM](https://predict-pm-amm.dev/) on Solana devnet. All collateral is test mUSDC.

- Live app: `<public URL>`
- Demo video: `<link>`
- Live scoreboard: `<public URL>/api/predict/stats`

## How it works

1. **Fund.** Participants commit mUSDC to a PREDICT Commitment Vault. Committers become the market's liquidity providers; a commitment is not a YES/NO position.
2. **Launch.** Once the vault reaches its target, anyone can launch it. PREDICT opens the pm-AMM market at the price the committers set.
3. **Trade.** Traders buy YES or NO, and can sell back to the pool any time before expiry, with a test wallet saved in their browser, or with Phantom, Solflare or Backpack. Fuse session limits (one market, a one-hour budget, a slippage cap) are checked before each trade, and PREDICT enforces the signed minimum output on-chain.
4. **Exit or claim.** Liquidity providers can withdraw before resolution (matched YES+NO pairs are redeemed to mUSDC straight away). After the creator resolves the market on-chain, winners claim and LPs claim their pool payout from the same page.

## Why the pm-AMM

YES/NO tokens pay 0 or 1 at expiry, so their risk changes as the deadline approaches. An order book needs market makers quoting every market; a constant-product pool prices a ratio, not a probability; parimutuel pools hide the price until entries close. PREDICT's pm-AMM prices outcomes as probabilities, quotes from the first second, and shrinks liquidity with √(time left) so LP losses arrive evenly rather than all at the end. Commitment Vaults let a community supply that opening liquidity before the market exists.

## Traction you can check

The scoreboard counts only **finalized** devnet PREDICT buys and sells that:

- carry a short-lived Fuse attestation bound to the wallet, market, blockhash, side, action (buy or sell), amount and minimum output;
- contain exactly one PREDICT swap between mUSDC and an outcome token, with token movements matching the attested amount to the unit (mUSDC spent on a buy, outcome tokens sold on a sell). YES↔NO swaps are not counted.

The submission checker verifies the YES and NO buys plus one separately verified sell on the featured market.

Swaps reported before finality are finalized by the server in the background, so a trade counts even if the tab closed. Trades made outside this app don't count.

## Run it

Node 24.

```bash
npm ci && npm --prefix apps/predict ci
npm --prefix apps/predict run build
cp .env.example .env    # set PREDICT_ATTESTATION_KEY (openssl rand -hex 32) and a dedicated devnet RPC
npm start               # http://localhost:8787
npm test
```

Deploy with `render.yaml` or `deploy/Dockerfile`; [docs/PREDICT_V2_WINNING_HANDOFF.md](docs/PREDICT_V2_WINNING_HANDOFF.md) has the full checklist and the demo script.

## Limits, stated plainly

- PREDICT markets resolve manually by their creator; there is no oracle.
- PREDICT has upgrade authority and no third-party audit.
- Fuse session limits are enforced in the browser; PREDICT enforces the minimum output on-chain.
- Devnet test funds only.

## Also in this repo

`/perps/` is a separate research lab: a prediction-market-conditioned SOL-PERP mandate. It is not PREDICT traction. See [docs/PERPS_LAB.md](docs/PERPS_LAB.md).

- **Signal:** a Solana-settled prediction market read from [Jupiter Prediction Markets](https://developers.jup.ag/docs/prediction) (`EVENT_SOURCE=jupiter`).
- **Policy:** the Fuse program on Solana commits the probability → exposure curve, a $30 hard cap, a kill line and an expiry, and rejects any target off the curve.
- **Execution:** Velocity on mainnet (`PERP_ADAPTER=velocity`). On devnet, a **simulated** venue (`PERP_ADAPTER=sim`); see the note below.

### Verified devnet run

Mandate `fuse_3f068e13f3`, Fuse account `AQHD73ShXr4eW5CDeC89kPzrXrpNUWrkLU9xm2kA8TAY`, program `C43aRCCQyAw28vCZ4GRTr8yPt7dTc8CbiY26VdZRRcEv`. Signal: Jupiter market `POLY-7477783`, "Solana above $70 on December 7?" (YES ≈ 0.60), which the curve maps to a $25 SOL-PERP long. The public verifier (`POST /api/verify`) returned **VERIFIED, 11/11 checks** for this run on 2026-12-01.

| # | Step | Devnet transaction |
|---|---|---|
| 1 | Mandate created (`init_fuse`) | [3QeabapzJ…](https://solscan.io/tx/3QeabapzJq569xx71Ls1EH5g8fiRdsyJEsorizq8tZsJ8RKSjWEih6DhTat4ucJtqNh799mAKXHTvjvnzUYnCrEG?cluster=devnet) |
| 2 | Armed (`arm_fuse`) | [26zs1v3Z…](https://solscan.io/tx/26zs1v3ZV2PWPvVB8zGK6tPa91T2Yp3xB4vrjTG7GDXEKSoddtC3xXL8A1uEkD1bDN5iTdiWqxDyKd7m3FionjvG?cluster=devnet) |
| 3 | Jupiter probability recorded (`accept_observation`) | [zgUS6uHM…](https://solscan.io/tx/zgUS6uHMfjpAYkX3yWWYaWcWWUkVg4MrC63NZS56r9TacjyNe4Bjddp2z9HQeT9T9JZ61ZenUkQ5yysbL1KvH8E?cluster=devnet) |
| 4 | $25 target approved by the program (`set_target`) | [3k9b12Po…](https://solscan.io/tx/3k9b12PSpJoTwFxsimixYCn1VXy16PXLEJzs5Q42ueY9YTacsmzd69uWEZeP7bcKLFmguZC9vEQ9nuFvetCfPyYw?cluster=devnet) |
| 5 | Simulated fill: open 0 → 0.3466 SOL | [25H5cqht…](https://solscan.io/tx/25H5cqhtGHoAtuBM6moNYe4LGF8fQcYEYTtfsKCQtMZrYaVxTNSgo3dKHcbtVrjdjPDSaQzywkwfbeLAFxvPzHGs?cluster=devnet) |
| 6 | Fill receipt anchored (`record_fill`) | [53toEQbY…](https://solscan.io/tx/53toEQbYwhx5ZnsGvXdwKeDUzqYJesTFj8gqZhQ72Po2FtkuWpLhuBFtMKaR42KUUqj6BFJsELzbjBCEasGVWMVz?cluster=devnet) |
| 7 | Kill (`trigger_authorized_kill`) | [4yJLVLDW…](https://solscan.io/tx/4yJLVLDWfpC4mcsouJiHTwfVjENhmbb1sW8AJ9QwK2bKHHT85oy3B9jrKsVorBDBBxoomSXKedP3b9rPPg5AaAyZ?cluster=devnet) |
| 8 | $0 target approved (`set_target`) | [3BCdaoKE…](https://solscan.io/tx/3BCdaoKEWCbUSddDW5cxygMPQytU1bVsmAU6anU16FTeFZ6Z4LfM4mb7ynViv1dE27dcy6rnT28RWLsyT688Vrax?cluster=devnet) |
| 9 | Simulated fill: close 0.3466 → 0 SOL | [5zVvYG6Q…](https://solscan.io/tx/5zVvYG6Q2q6Vspp2CJ6vMravmRdRckVzvjbxmDxkC9pxsQYiTdpeJydjjCjRkMuM9Rvju2eERuiAvA4XDoaSL2FE?cluster=devnet) |
| 10 | Close receipt anchored (`record_fill`) | [36hRTwoV…](https://solscan.io/tx/36hRTwoVyBaHzyBMoy6j2wzAxjQftBetPjhWMTDfdWjkXVtNPBNKivAwkbyZg7SRoC1ofijuxE7u6voHL2BZFQxj?cluster=devnet) |

**Why devnet fills are simulated.** Velocity's devnet SOL-PERP oracle has not updated for about 44 days (`oracle_delay=9591130` slots), so the venue rejects every devnet order ("oracle not valid for low risk fills"). Velocity mainnet's oracle is live. The `sim` venue fills at **Velocity's live mainnet SOL-PERP oracle price** and writes one devnet memo transaction per fill (steps 5 and 9), signed by the venue wallet and labelled `KULT-FUSE SIMULATED FILL`. The verifier re-reads that memo from chain. Everything else in the table is a real Fuse program instruction. On mainnet, set `PERP_ADAPTER=velocity`; `sim` refuses to run outside devnet.
