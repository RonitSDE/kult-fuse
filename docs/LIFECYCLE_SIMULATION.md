# Fuse v2.3.0 lifecycle rehearsal

Recorded on 1 December 2026 with `npm run sim` on Node 24.22.3 and Rust 1.100.1. The sponsor’s pinned Rust program ran natively in Solana ProgramTest. ProgramTest account data and transaction metadata were used to exercise the same evidence rules as the public submission checker. See the [simulator README](../tools/lifecycle-sim/README.md) for harness details.

## Result

```text
PREDICT program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y running natively in solana-program-test · chain clock 2026-12-01T10:31:00.000Z
PASS  vault created via send.createVault
PASS  two commitments recorded (YES 120 + NO 80 mUSDC)  (vault fields: authority, vaultId, collateralMint, name, commitEndTs, marketEndTs, yesTotal, noTotal, commitCount, minTotal, launched, winningPriceBps, market, lpPosition, bump, launchExcessYes, launchExcessNo, reserved)
PASS  well-funded vault refuses launch while commitments are open  (CommitPhaseNotEnded)
PASS  underfunded vault refuses launch after commitments close  (VaultBelowMinTotal)
PASS  underfunded vault returns the full 5 mUSDC commitment
PASS  market launched by a non-creator payer; authority is the vault creator  (65kKJ8tQGtW4v3sAczA3UrwDUrztoBp6bfGcJaEJh8KQ)
PASS  opening YES price reflects commitments (120 YES / 80 NO)  (YES 60.00%)
PASS  alice buys YES for 25.000000 mUSDC: finalized + attested receipt
PASS    buy quote never overstates the fill and is within 10 ppm of it  (quoted 39.494658, got 39.494842, Δ 184 raw)
PASS  bob buys NO for 20.000000 mUSDC: finalized + attested receipt
PASS    buy quote never overstates the fill and is within 10 ppm of it  (quoted 50.839743, got 50.839989, Δ 246 raw)
PASS  carol buys YES for 10.000000 mUSDC: finalized + attested receipt
PASS    buy quote never overstates the fill and is within 10 ppm of it  (quoted 16.422765, got 16.422837, Δ 72 raw)
PASS  alice sells 40% of her YES before expiry: finalized + attested receipt
PASS    sell quote never overstates the payout and is within 10 ppm (after 12h of accrual)  (quoted 9.238748, got 9.238785, Δ 37 raw)
PASS  bob sells 25% of his NO: quote never overstates the payout, within 10 ppm  (Δ 21 raw)
PASS  a trade that spends more than its attestation is not counted  (Missing, expired or mismatched Fuse attestation)
PASS  replaying another trade’s attestation is not counted  (Missing, expired or mismatched Fuse attestation)
PASS  a fill below the signed minimum is rejected by the program; no funds move  (SlippageExceeded)
PASS  LP withdrawal lands, then redemption fails: withdrawal receipt already saved
PASS  clicking again resumes with the redemption only  (redeemPair)
PASS  LP ends with mUSDC back and at most one side left over  (deposited 50.000000, back 50.000005 mUSDC + 0.000001 YES + 0.000000 NO)
PASS  LP exit stops when the active wallet changes
PASS  trading is refused after expiry
PASS  vault creator resolves the market YES
PASS  winners are paid 1 mUSDC per YES token  (alice +23.696906, carol +24.504730, bob +0.000000)
PASS  c1 claims LP payout after resolution (claimCommitter → claimLpResiduals → claimWinnings)  (+117.614671 mUSDC; leftover NO 0.000000)
PASS    c1: a second click opens no wallet popup (nothing left to send)
PASS  c2 claims LP payout after resolution (claimCommitter → claimLpResiduals → claimWinnings)  (+78.409781 mUSDC; leftover NO 0.000000)
PASS    c2: a second click opens no wallet popup (nothing left to send)
Final standings (finalized, attested Fuse trades):
  #1 alice  spent   25.00  received   9.24  holding 23.70 YES / 0.00 NO  result +7.935691
  #2 carol  spent   10.00  received   0.00  holding 16.42 YES / 0.00 NO  result +6.422837
  #3 bob    spent   20.00  received   5.04  holding 0.00 YES / 38.13 NO  result -14.956362
PASS  standings result for alice equals the wallet's actual on-chain mUSDC change  (standings 7.935691, chain 7.935691)
PASS  standings result for bob equals the wallet's actual on-chain mUSDC change  (standings -14.956362, chain -14.956362)
PASS  carol’s uncounted trades (over-spend, replay) are excluded from her result  (counted buys 1)
PASS  scoreboard counts 3 buys and 2 sells from 3 wallets  ({"buys":3,"sells":2,"wallets":3})
PASS  submission evidence: alice’s sell passes the independent sell check
PASS  full submission proof validates the vault-to-claim sequence and committer payout  (13 transactions; opening YES 60%; LP payout 117.614671 mUSDC)
36/36 checks passed
```

## Release verification

| Check | Result | Scope |
| --- | --- | --- |
| Node tests | 222/222 passed | Includes Devnet-only failover and incomplete-history ranking |
| PREDICT lifecycle | 36/36 passed | Local Solana runtime, including 13 verified lifecycle transactions |
| Browser | 8/8 passed | Funding, trading, closed and resolved at 390 px and 1,440 px, using accounts captured from ProgramTest |
| Frontend | Syntax check and production build passed | The largest compressed JS chunk is approximately 184 kB |
| Live Devnet preflight | Passed | RPC identity, executable sponsor program and readable receipt store |
| Live submission proof | Pending | Requires a public same-build deployment, finalized lifecycle transactions, and demo video |

The local simulation uses test wallet identities and a mock Metaplex CPI. The browser check used captured program accounts and did not send transactions. Run the hosted faucet, signing and settlement flow before submitting. Simulator transactions and wallet counts represent rehearsal activity.
