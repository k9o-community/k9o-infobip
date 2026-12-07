import { describe, expect, test } from "bun:test";
import { CONSOLE_ROUTES_MAP, _fmtEpoch, _noOutcome, _orderedCounts } from "../src/console.tsx";
import { manifest } from "../manifest.ts";

describe("console page", () => {
  test("every route key is declared by the manifest, and the manifest declares no other", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP).sort()).toEqual([...(manifest.surfaces?.console?.routes ?? [])].sort());
  });

  test("status counts read in the order a message moves, unknown words last", () => {
    expect(_orderedCounts({ read: 1, failed: 2, accepted: 3, weird: 4, sent: 5 }).map(([s]) => s)).toEqual(["accepted", "sent", "read", "failed", "weird"]);
  });

  test("calls with no verified outcome read as no outcome, not as failures; a mix does not", () => {
    expect(_noOutcome({ none: 3 })).toBe(true);
    expect(_noOutcome({ none: 1, answered: 2 })).toBe(false);
    expect(_noOutcome({})).toBe(false);
  });

  test("a missing time shows a dash", () => {
    expect(_fmtEpoch(undefined)).toBe("—");
    expect(_fmtEpoch(1_700_000_000)).not.toBe("—");
  });
});
