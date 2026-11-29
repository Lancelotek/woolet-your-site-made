import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { balancePaymentDetails } from "../../supabase/functions/_shared/bespoke-balance-payment";

describe("Bespoke balance promotions", () => {
  it("records $392 actually paid after a $49 BESPOKE49 discount on a $441 balance", async () => {
    const retrieve = vi.fn().mockResolvedValue({ id: "cs_test_balance", discounts: [{ promotion_code: { id: "promo_test", code: "BESPOKE49" } }] });
    const result = await balancePaymentDetails({ id: "cs_test_balance", payment_status: "paid", amount_total: 39200, total_details: { amount_discount: 4900 } }, { source: "existing" }, retrieve);
    expect(result).toEqual({ balance_paid_cents: 39200, metadata: { source: "existing", balance_discount_cents: 4900, balance_discount_code: "BESPOKE49", balance_promotion_code_ids: ["promo_test"] } });
    expect(retrieve).toHaveBeenCalledWith("cs_test_balance");
  });

  it("keeps the full balance with no discount and no additional Stripe request", async () => {
    const retrieve = vi.fn();
    const result = await balancePaymentDetails({ id: "cs_test_balance", payment_status: "paid", amount_total: 44100 }, {}, retrieve);
    expect(result?.balance_paid_cents).toBe(44100);
    expect(result?.metadata.balance_discount_cents).toBe(0);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("does not record an unsettled balance as paid", async () => {
    expect(await balancePaymentDetails({ id: "cs_test_balance", payment_status: "unpaid", amount_total: 39200 }, {}, vi.fn())).toBeNull();
  });

  it("records a fully discounted zero payment", async () => {
    const result = await balancePaymentDetails({ id: "cs_test_balance", payment_status: "no_payment_required", amount_total: 0, total_details: { amount_discount: 4900 } }, {}, async () => ({ id: "cs_test_balance", discounts: [{ promotion_code: { id: "promo_test", code: "BESPOKE49" } }] }));
    expect(result?.balance_paid_cents).toBe(0);
    expect(result?.metadata.balance_discount_cents).toBe(4900);
  });

  it("enables code entry only on the balance checkout", () => {
    const balance = readFileSync("supabase/functions/bespoke-balance/index.ts", "utf8");
    const deposit = readFileSync("supabase/functions/create-checkout/index.ts", "utf8");
    expect(balance).toContain("allow_promotion_codes: true");
    expect(deposit).not.toContain("allow_promotion_codes: true");
    expect(deposit).toContain("allow_promotion_codes: false");
  });
});