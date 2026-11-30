import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { isValidShippingPhone } from "../../supabase/functions/_shared/shipping-phone";

const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, "utf8");

describe("isValidShippingPhone", () => {
  it("accepts numbers with a country code", () => {
    expect(isValidShippingPhone("+1 555 123 4567")).toBe(true);
    expect(isValidShippingPhone("+48 600-100-200")).toBe(true);
    expect(isValidShippingPhone("+15551234567")).toBe(true);
  });
  it("rejects empty, local or too-short numbers", () => {
    expect(isValidShippingPhone("")).toBe(false);
    expect(isValidShippingPhone(null)).toBe(false);
    expect(isValidShippingPhone("555 123 4567")).toBe(false);
    expect(isValidShippingPhone("+1 23")).toBe(false);
    expect(isValidShippingPhone("+1 555 abc 4567")).toBe(false);
  });
});

describe("phone is collected on every purchase", () => {
  it("Bespoke deposit checkout asks Stripe for a phone", () => {
    expect(read("supabase/functions/create-bespoke-checkout/index.ts")).toMatch(/phone_number_collection:\s*\{\s*enabled:\s*true\s*\}/);
  });
  it("Founder Edition checkout asks Stripe for a phone", () => {
    expect(read("supabase/functions/create-checkout/index.ts")).toMatch(/phone_number_collection:\s*\{\s*enabled:\s*true\s*\}/);
  });
  it("balance checkout asks for a phone when the order has none", () => {
    expect(read("supabase/functions/bespoke-balance/index.ts")).toMatch(/shipping_phone[\s\S]*phone_number_collection/);
  });
  it("measurements submit rejects a missing or invalid phone", () => {
    const src = read("supabase/functions/bespoke-measurements-submit/index.ts");
    expect(src).toContain("!ship || !name || !phone");
    expect(src).toContain('error: "invalid_phone"');
  });
});
