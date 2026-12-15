import { describe, expect, it } from "vitest";
import { batches, SQL_MAX_PARAMS } from "../src/index.ts";

describe("batches", () => {
  it("splits lists at the platform bound-parameter limit", () => {
    expect(SQL_MAX_PARAMS).toBe(100);
    const out = batches(Array.from({ length: 250 }, (_, i) => i));
    expect(out.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(out.flat()).toHaveLength(250);
  });

  it("returns no batches for an empty list and rejects a zero size", () => {
    expect(batches([])).toEqual([]);
    expect(() => batches([1], 0)).toThrow(RangeError);
  });
});
