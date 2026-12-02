import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("configurator preview when no exact render is available", () => {
  const src = readFileSync("src/pages/bespoke/Configurator.tsx", "utf8");

  it("falls back to the buyer's own front + temple pair before the black-temple front preview", () => {
    expect(src).toContain("aiPreviewUrl ?? fallbackUrl ?? frontOnlyUrl");
  });

  it("says what in the picture differs from the build on render limit and on failure", () => {
    expect(src).toContain('showClosest("Render limit for this visit reached.")');
    expect(src).toContain('showClosest("The render did not load this time.")');
    expect(src).toContain("The picture shows ${differs.join(\" and \")}");
  });
});
