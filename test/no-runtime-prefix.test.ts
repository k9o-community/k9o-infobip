import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";

describe("runtime API prefix", () => {
  test("the manifest does not set a runtime API prefix (the platform derives it)", () => {
    const rt = manifest.surfaces.runtime_api as unknown as Record<string, unknown>;
    expect(rt).toBeDefined();
    expect("prefix" in rt).toBe(false);
    expect(rt.spec).toBe("./openapi.yaml");
  });
});
