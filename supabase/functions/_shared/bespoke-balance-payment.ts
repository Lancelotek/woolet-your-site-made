// Reconcile only Stripe-confirmed balance amounts; never infer payment from the order price.
interface PromotionCode { id: string; code: string }
interface BalanceSession {
  id: string;
  payment_status?: string;
  amount_total?: number | null;
  total_details?: { amount_discount?: number | null } | null;
  discounts?: Array<{ promotion_code?: string | PromotionCode | null }> | null;
}

export async function balancePaymentDetails(
  session: BalanceSession,
  metadata: Record<string, unknown>,
  retrieveSession: (id: string) => Promise<BalanceSession>,
) {
  if (session.payment_status === "unpaid") return null;
  const paidCents = session.amount_total;
  const discountCents = session.total_details?.amount_discount ?? 0;
  if (!Number.isInteger(paidCents) || typeof paidCents !== "number" || paidCents < 0 ||
      !Number.isInteger(discountCents) || discountCents < 0) {
    throw new Error("Invalid Stripe balance amounts");
  }
  // Webhook sessions contain promotion IDs; expand them to preserve the actual code entered.
  const expanded = discountCents > 0 ? await retrieveSession(session.id) : session;
  const promotions = (expanded.discounts ?? []).flatMap((d) => {
    const p = d.promotion_code;
    if (typeof p === "string") throw new Error("Stripe promotion code was not expanded");
    return p ? [p] : [];
  });
  return {
    balance_paid_cents: paidCents,
    metadata: {
      ...metadata,
      balance_discount_cents: discountCents,
      balance_discount_code: promotions.map((p) => p.code).join(", "),
      balance_promotion_code_ids: promotions.map((p) => p.id),
    },
  };
}