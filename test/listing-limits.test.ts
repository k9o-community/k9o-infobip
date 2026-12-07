/**
 * The signer's manifest validator (`validateManifest`) refuses a `listing.tagline` over 64 characters. 0.3.1 carried 109 and was
 * refused at signing; this keeps the listing text inside the limits the validator checks.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";

describe("listing limits", () => {
  test("the tagline is a non-empty string of at most 64 characters", () => {
    const tagline = manifest.listing?.tagline;
    expect(typeof tagline).toBe("string");
    expect((tagline as string).length).toBeGreaterThan(0);
    expect((tagline as string).length).toBeLessThanOrEqual(64);
  });
});

describe("listing copy says only what the code does", () => {
  test("no webhook-backed claim, no signing secret, no WhatsApp or email lead in the tagline", () => {
    const text = `${manifest.listing?.tagline} ${manifest.listing?.description} ${manifest.description}`;
    expect(text).not.toMatch(/delivery (status|report)s?|replies|inbound|opt-?outs?|de-?dupl|signing secret|webhook|subscription/i);
    expect(manifest.listing?.tagline).not.toMatch(/^email|whatsapp/i);
    expect(text).not.toMatch(/\b(product|honest)/i);
  });
});
