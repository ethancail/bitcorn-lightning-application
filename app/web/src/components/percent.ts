// A share as a person types it, in percent, and as it is stored: in millionths (ppm).
// Four digits after the point are one ppm, so every stored share can be shown and typed whole.

export const percentText = (ppm: number): string => String(ppm / 10_000);

/** Null when it isn't a percentage from 0 to 100: no digit is dropped or rounded away to make it one. */
export function ppmFromPercent(typed: string): number | null {
  const bare = typed.trim().replace(/\s*%$/, "");
  if (!/^(\d{1,3}(\.\d{0,4})?|\.\d{1,4})$/.test(bare)) return null;
  const ppm = Math.round(Number(bare) * 10_000);
  return ppm <= 1_000_000 ? ppm : null;
}
