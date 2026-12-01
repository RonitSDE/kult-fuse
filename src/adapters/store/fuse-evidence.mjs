// Read-only proof of a receipt anchor. A confirmed signature alone proves neither
// that it called Fuse nor that it committed this receipt to this mandate.
const key = (x) => typeof x?.toBase58 === 'function' ? x.toBase58() : String(x ?? '');
const hex = (x) => Buffer.from(x ?? []).toString('hex');

// Event field names depend on the Anchor coder: camelCase from a Program, snake_case from a
// BorshCoder over the raw IDL. Accept either.
const field = (d, camel, snake) => d?.[camel] ?? d?.[snake];

export function matchingFillRecord(events, { fusePda, receipt }) {
  // Anchor 0.31's Program coder camelCases event names ("fillRecorded"); the IDL says "FillRecorded".
  return events.some(({ name, data }) => String(name).toLowerCase() === 'fillrecorded'
    && key(data?.fuse) === fusePda
    && hex(field(data, 'receiptHash', 'receipt_hash')) === receipt.hash
    && Number(field(data, 'executionNonce', 'execution_nonce')?.toString?.()) === Number(receipt.sequence)
    // record_fill sends whole dollars via Math.trunc (anchor-fuse-client bn()); compare the same way.
    && Number(field(data, 'filledExposureUsd', 'filled_exposure_usd')?.toString?.()) === Math.trunc(Number(receipt.filledExposureAfterUsd)));
}

export async function fuseFillEvidence({ connection, program, fusePda, signature, receipt }) {
  const tx = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (!tx || tx.meta?.err || !Array.isArray(tx.meta?.logMessages)) return { ok: false, why: 'anchor transaction missing, failed, or has no logs' };
  const keys = tx.transaction.message.staticAccountKeys || tx.transaction.message.accountKeys || [];
  if (!keys.some((k) => key(k) === key(program.programId)) || !keys.some((k) => key(k) === fusePda)) {
    return { ok: false, why: 'anchor references a different program or mandate' };
  }
  const { EventParser } = await import('@coral-xyz/anchor');
  const events = [...new EventParser(program.programId, program.coder).parseLogs(tx.meta.logMessages)];
  if (!matchingFillRecord(events, { fusePda, receipt })) return { ok: false, why: 'no matching FillRecorded event for receipt hash, nonce, position and Fuse account' };
  return { ok: true, slot: tx.slot };
}
