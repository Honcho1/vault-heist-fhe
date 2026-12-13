import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_UINT256,
  parsePositiveUint256MatchId,
} from "../src/lib/matchId.ts";

describe("Phase F: Strict positive uint256 matchId validation", () => {
  it("accepts valid positive decimal uint256 values up to 2^256 - 1", () => {
    assert.equal(parsePositiveUint256MatchId("1"), 1n);
    assert.equal(parsePositiveUint256MatchId("42"), 42n);
    assert.equal(parsePositiveUint256MatchId(1), 1n);
    assert.equal(parsePositiveUint256MatchId(Number.MAX_SAFE_INTEGER), BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(parsePositiveUint256MatchId(1n), 1n);
    assert.equal(parsePositiveUint256MatchId(MAX_UINT256), MAX_UINT256);
    assert.equal(
      parsePositiveUint256MatchId(MAX_UINT256.toString()),
      MAX_UINT256
    );
  });

  it("rejects zero, negatives, leading zeros, whitespace, hex, scientific notation, and overflow", () => {
    const invalidInputs = [
      null,
      undefined,
      "",
      "0",
      0,
      0n,
      -1,
      -5n,
      "-1",
      "01",
      "007",
      " 1",
      "1 ",
      " 1 ",
      "1\n",
      "+1",
      "0x1",
      "0x10",
      "1e2",
      "1.5",
      "1_000",
      "abc",
      "1;DROP TABLE",
      NaN,
      Infinity,
      -Infinity,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_UINT256 + 1n,
      (MAX_UINT256 + 1n).toString(),
      "9".repeat(100),
    ];

    for (const input of invalidInputs) {
      assert.equal(
        parsePositiveUint256MatchId(input),
        null,
        `expected null for ${String(input)}`
      );
    }
  });
});
