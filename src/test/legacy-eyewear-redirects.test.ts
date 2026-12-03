import { describe, it, expect } from "vitest";
import { resolveRedirect } from "@/config/redirects";
describe("legacy Shopify eyewear redirects", () => {
  it("maps old product, page and policy URLs to current pages", () => {
    expect(resolveRedirect("/products/woolet-007-round-panto-black")).toBe("/en/products/007");
    expect(resolveRedirect("/products/woolet-009-soft-square-havana-readers")).toBe("/en/products/009");
    expect(resolveRedirect("/products/woolet-007-new-variant")).toBe("/en/products/007");
    expect(resolveRedirect("/products/woolet-bespoke-custom-fit-eyewear")).toBe("/en/bespoke");
    expect(resolveRedirect("/policies/privacy-policy")).toBe("/en/privacy-policy");
    expect(resolveRedirect("/pages/how-it-fits")).toBe("/en/fit");
    expect(resolveRedirect("/en/collections/sunglasses-for-big-headsimage_group")).toBe("/en/collections/sunglasses-for-big-heads");
    expect(resolveRedirect("/products/smart-wallet-howl")).toBe("/en");
  });
});
