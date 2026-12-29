/** The outputs of a raw transaction (hex), in order. */
export function rawTxOutputs(rawHex: string): Array<{ tokens: number; script: string }> {
  const tx = Buffer.from(rawHex, "hex");
  let at = 4; // version
  if (tx[at] === 0) at += 2; // segwit marker and flag
  const count = () => {
    const first = tx.readUInt8(at++);
    if (first < 0xfd) return first;
    const size = first === 0xfd ? 2 : 4;
    at += size;
    return tx.readUIntLE(at - size, size);
  };
  for (let inputs = count(); inputs > 0; inputs--) {
    at += 36; // the output it spends
    const script = count();
    at += script + 4; // and the sequence
  }
  const outputs: Array<{ tokens: number; script: string }> = [];
  for (let left = count(); left > 0; left--) {
    const tokens = Number(tx.readBigUInt64LE(at));
    at += 8;
    const size = count();
    outputs.push({ tokens, script: tx.subarray(at, at + size).toString("hex") });
    at += size;
  }
  return outputs;
}

/** What a raw transaction (hex) pays out, over all its outputs. */
export function outputsTotalSats(rawHex: string): number {
  return rawTxOutputs(rawHex).reduce((sum, output) => sum + output.tokens, 0);
}
