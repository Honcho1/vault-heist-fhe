export const MAX_UINT256 = (1n << 256n) - 1n;

const POSITIVE_DECIMAL_UINT_REGEX = /^[1-9][0-9]*$/;

/**
 * Strictly validates match IDs as positive decimal uint256 values (`1 .. 2^256 - 1`).
 * Rejects zero, negatives, leading zeros, whitespace, hex strings, decimals,
 * scientific notation, oversized uint256 values, and unsafe JS floats.
 */
export function parsePositiveUint256MatchId(
  rawMatchId: bigint | number | string | null | undefined
): bigint | null {
  if (rawMatchId === null || rawMatchId === undefined) {
    return null;
  }

  if (typeof rawMatchId === "bigint") {
    return rawMatchId > 0n && rawMatchId <= MAX_UINT256 ? rawMatchId : null;
  }

  if (typeof rawMatchId === "number") {
    if (!Number.isSafeInteger(rawMatchId) || rawMatchId <= 0) {
      return null;
    }
    const parsed = BigInt(rawMatchId);
    return parsed <= MAX_UINT256 ? parsed : null;
  }

  if (typeof rawMatchId === "string") {
    if (!POSITIVE_DECIMAL_UINT_REGEX.test(rawMatchId)) {
      return null;
    }
    try {
      const parsed = BigInt(rawMatchId);
      return parsed > 0n && parsed <= MAX_UINT256 ? parsed : null;
    } catch {
      return null;
    }
  }

  return null;
}
