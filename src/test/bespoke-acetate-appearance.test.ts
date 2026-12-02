import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { acetateAppearance, describeAcetate } from "../../supabase/functions/_shared/bespoke-acetate-appearance";

describe("acetate appearance notes for the AI render", () => {
  it("describes Smoky horn & gold streak as near-black with gold", () => {
    expect(acetateAppearance("A497 3008")).toMatch(/near-black/);
    expect(acetateAppearance("a497-3008")).toMatch(/gold/);
    expect(describeAcetate("Smoky horn & gold streak (A497 3008)", "A497 3008")).toContain("near-black");
  });

  it("leaves other sheets as their name only", () => {
    expect(describeAcetate("Dark tortoise (P632 0006)", "P632 0006")).toBe('"Dark tortoise (P632 0006)"');
  });

  it("the render prompt uses the notes for front and temples", () => {
    const fn = readFileSync("supabase/functions/bespoke-preview-render/index.ts", "utf8");
    expect(fn).toContain("describeAcetate(frontColor, frontCode)");
    expect(fn).toContain("describeAcetate(templeColor, templeCode)");
  });
});
