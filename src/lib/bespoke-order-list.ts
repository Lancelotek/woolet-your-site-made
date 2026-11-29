// Pure helpers behind the Bespoke order list: which tab an order belongs to,
// the search box and the archive flag. Kept free of React so they are tested
// directly and the table, the counts and the exports never disagree.

import { crmStageOf, SHIPPED_STAGE } from "@/lib/bespoke-crm";

export type OrderView = "active" | "shipped" | "archived" | "all";

export const ORDER_VIEWS: { id: OrderView; label: string; hint: string }[] = [
  { id: "active", label: "In progress", hint: "Everything not shipped yet" },
  { id: "shipped", label: "Shipped", hint: "Parcel sent" },
  { id: "all", label: "All", hint: "Every order except the archive" },
  { id: "archived", label: "Archive", hint: "Hidden orders: tests, duplicates, cancelled" },
];

type OrderLike = Record<string, unknown>;

/**
 * Archived = hidden from the working lists, nothing deleted. The flag lives in
 * the order's metadata (merged, never replaced) so it needs no schema change
 * and survives every other write to the order.
 */
export function archivedAt(order: OrderLike): string | null {
  const meta = order.metadata as Record<string, unknown> | null | undefined;
  const v = meta?.archived_at;
  return typeof v === "string" && v ? v : null;
}

export const isArchived = (order: OrderLike) => archivedAt(order) !== null;

export function orderInView(order: OrderLike, view: OrderView): boolean {
  const archived = isArchived(order);
  if (view === "archived") return archived;
  if (archived) return false;
  if (view === "all") return true;
  const shipped = crmStageOf(order) >= SHIPPED_STAGE;
  return view === "shipped" ? shipped : !shipped;
}

const norm = (v: unknown) =>
  String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

/**
 * Every word must appear somewhere in the order's name, email, case number,
 * frame, country or tracking number. "0010", "brian", "west crown" all work.
 */
export function matchesSearch(order: OrderLike, query: string): boolean {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [
    order.customer_name,
    order.customer_email,
    order.case_no,
    order.frame_name,
    order.shipping_country,
    order.shipping_city,
    order.shipping_name,
    order.tracking_number,
    order.source,
  ]
    .map(norm)
    .join(" ");
  return words.every((w) => hay.includes(w));
}

export function countByView(orders: OrderLike[]): Record<OrderView, number> {
  const out: Record<OrderView, number> = { active: 0, shipped: 0, archived: 0, all: 0 };
  for (const o of orders) for (const v of ORDER_VIEWS) if (orderInView(o, v.id)) out[v.id] += 1;
  return out;
}

/** What a permanent delete asks the operator to type: the case number, else the email. */
export const deleteConfirmToken = (order: OrderLike) =>
  String(order.case_no || order.customer_email || "DELETE").trim();

/** Short case label for the list, e.g. "WLT-BSP-2026-0010" → "0010". */
export const caseShort = (caseNo: unknown) => {
  const s = String(caseNo ?? "");
  const m = s.match(/(\d{3,})$/);
  return m ? m[1] : s;
};
