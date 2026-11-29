import { describe, expect, it } from "vitest";
import {
  archivedAt,
  caseShort,
  countByView,
  deleteConfirmToken,
  matchesSearch,
  orderInView,
} from "@/lib/bespoke-order-list";

const order = (o: Record<string, unknown> = {}) => ({
  customer_name: "Brian K West",
  customer_email: "brian@example.com",
  case_no: "WLT-BSP-2026-0010",
  frame_name: "Woolet Bespoke — Crown Panto",
  shipping_country: "US",
  crm_stage: 4,
  metadata: {},
  ...o,
});

describe("archive flag", () => {
  it("reads archived_at from metadata only", () => {
    expect(archivedAt(order())).toBeNull();
    expect(archivedAt(order({ metadata: null }))).toBeNull();
    expect(archivedAt(order({ metadata: { archived_at: "2026-11-29T10:00:00Z" } }))).toBe("2026-11-29T10:00:00Z");
  });
});

describe("order tabs", () => {
  const active = order();
  const shipped = order({ crm_stage: 6 });
  const archived = order({ metadata: { archived_at: "2026-11-29T10:00:00Z" } });

  it("keeps archived orders out of every working tab", () => {
    for (const v of ["active", "shipped", "all"] as const) expect(orderInView(archived, v)).toBe(false);
    expect(orderInView(archived, "archived")).toBe(true);
  });

  it("splits in-progress from shipped", () => {
    expect(orderInView(active, "active")).toBe(true);
    expect(orderInView(active, "shipped")).toBe(false);
    expect(orderInView(shipped, "shipped")).toBe(true);
    expect(orderInView(shipped, "active")).toBe(false);
  });

  it("counts each tab", () => {
    expect(countByView([active, shipped, archived])).toEqual({ active: 1, shipped: 1, all: 2, archived: 1 });
  });
});

describe("search", () => {
  it("matches name, email, case number and frame, ignoring case and accents", () => {
    expect(matchesSearch(order(), "")).toBe(true);
    expect(matchesSearch(order(), "0010")).toBe(true);
    expect(matchesSearch(order(), "west crown")).toBe(true);
    expect(matchesSearch(order(), "BRIAN@")).toBe(true);
    expect(matchesSearch(order({ customer_name: "Marek Cieśla" }), "ciesla")).toBe(true);
    expect(matchesSearch(order(), "aviator")).toBe(false);
  });
});

describe("delete confirmation", () => {
  it("asks for the case number, else the email", () => {
    expect(deleteConfirmToken(order())).toBe("WLT-BSP-2026-0010");
    expect(deleteConfirmToken(order({ case_no: null }))).toBe("brian@example.com");
  });

  it("shortens the case number for the list", () => {
    expect(caseShort("WLT-BSP-2026-0010")).toBe("0010");
  });
});
