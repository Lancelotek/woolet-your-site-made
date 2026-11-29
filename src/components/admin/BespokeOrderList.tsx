// The Bespoke order list: search, tabs, a compact readable table and a menu of
// actions on every row. Modelled on Shopify Orders / Linear: one line per
// order, the few facts needed to decide what to do next, everything else one
// click away in the order panel.

import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, Search, X } from "lucide-react";
import { bespokeOrderGaps, lensWithStrength } from "@/lib/bespoke-gaps";
import { CRM_STAGES, crmStageOf } from "@/lib/bespoke-crm";
import {
  ORDER_VIEWS,
  archivedAt,
  caseShort,
  countByView,
  deleteConfirmToken,
  isArchived,
  type OrderView,
} from "@/lib/bespoke-order-list";
import { StageCell } from "@/components/admin/BespokeCrm";

export const A = {
  bg: "#0b0a09",
  panel: "#151311",
  raised: "#1d1a17",
  ink: "#f3eee6",
  dim: "rgba(243,238,230,0.78)",
  mute: "rgba(243,238,230,0.56)",
  gold: "#d1ae66",
  hair: "rgba(243,238,230,0.12)",
  red: "#ef8a73",
  redLine: "rgba(239,138,115,0.55)",
  green: "#6fcf8f",
};
export const ADMIN_SANS = "'Inter', 'Barlow', -apple-system, BlinkMacSystemFont, sans-serif";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows are loose DB records, as in BespokeAdmin
type Row = Record<string, any>;

const fmtDay = (v?: string | null) =>
  v ? new Date(v).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—";
const fmtMoney = (cents?: number | null, currency?: string | null) =>
  cents == null
    ? "—"
    : new Intl.NumberFormat("en-US", { style: "currency", currency: (currency ?? "usd").toUpperCase() }).format(cents / 100);
const frameShort = (name?: string | null) =>
  (name ?? "").replace(/^Woolet\s+Bespoke\s*[—–-]\s*/i, "") || "—";
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
const countryName = (c?: string | null) => {
  const code = (c ?? "").trim().toUpperCase();
  if (code.length !== 2) return c || "—";
  return regionNames.of(code) ?? code;
};

/** Everything that stops the parcel, plus the customer uploads still missing. */
export function orderIssues(r: Row): string[] {
  // Already shipped: nothing left to chase on this order.
  if (crmStageOf(r) >= CRM_STAGES.length) return [];
  const issues = bespokeOrderGaps(r);
  if (!r.measurements_submitted_at) issues.push("Measurements not submitted");
  if (!r.has_photo) issues.push("No customer photo");
  if (r.production_blocked) issues.push("Production paused - fit needs review");
  return issues;
}

/* -------------------------------------------------------------------------- */
/* Toolbar                                                                    */
/* -------------------------------------------------------------------------- */

export function OrderToolbar({
  rows,
  view,
  onView,
  stage,
  onStage,
  query,
  onQuery,
}: {
  rows: Row[];
  view: OrderView;
  onView: (v: OrderView) => void;
  stage: number | "all";
  onStage: (s: number | "all") => void;
  query: string;
  onQuery: (q: string) => void;
}) {
  const counts = countByView(rows);
  const inputRef = useRef<HTMLInputElement>(null);

  // "/" jumps to the search box, as in Linear, GitHub and Gmail.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "/" && !(t && /input|textarea|select/i.test(t.tagName))) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const stageRows = rows.filter((r) => !isArchived(r));
  return (
    <div style={{ display: "grid", gap: 14, marginBottom: 16 }}>
      <div role="tablist" aria-label="Order lists" style={{ display: "flex", gap: 4, borderBottom: `1px solid ${A.hair}`, flexWrap: "wrap" }}>
        {ORDER_VIEWS.map((v) => {
          const on = v.id === view;
          return (
            <button
              key={v.id}
              role="tab"
              aria-selected={on}
              title={v.hint}
              onClick={() => onView(v.id)}
              style={{
                background: "none",
                border: "none",
                borderBottom: `2px solid ${on ? A.gold : "transparent"}`,
                color: on ? A.ink : A.mute,
                fontFamily: ADMIN_SANS,
                fontSize: 15,
                fontWeight: on ? 600 : 500,
                padding: "10px 14px",
                marginBottom: -1,
                cursor: "pointer",
              }}
            >
              {v.label}{" "}
              <span style={{ fontSize: 13, color: on ? A.gold : A.mute, fontWeight: 500 }}>{counts[v.id]}</span>
            </button>
          );
        })}
      </div>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
        <label style={{ position: "relative", flex: "1 1 280px", maxWidth: 420 }}>
          <Search size={16} style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", color: A.mute }} aria-hidden />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Search name, email, order no., city…  ( / )"
            aria-label="Search orders"
            style={{
              width: "100%",
              padding: "10px 34px 10px 36px",
              background: A.panel,
              border: `1px solid ${A.hair}`,
              borderRadius: 6,
              color: A.ink,
              fontFamily: ADMIN_SANS,
              fontSize: 15,
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onQuery("")}
              style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: A.mute, cursor: "pointer", padding: 4 }}
            >
              <X size={16} />
            </button>
          )}
        </label>

        {view !== "archived" && (
          <label style={{ display: "inline-flex", alignItems: "center", gap: 8, color: A.dim, fontSize: 14, fontFamily: ADMIN_SANS }}>
            Stage
            <select
              value={String(stage)}
              onChange={(e) => onStage(e.target.value === "all" ? "all" : Number(e.target.value))}
              style={{ background: A.panel, color: A.ink, border: `1px solid ${A.hair}`, padding: "9px 10px", borderRadius: 6, fontSize: 14, fontFamily: ADMIN_SANS }}
            >
              <option value="all">All stages</option>
              {CRM_STAGES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id}. {s.label} ({stageRows.filter((r) => crmStageOf(r) === s.id).length})
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Row menu                                                                   */
/* -------------------------------------------------------------------------- */

export type RowAction = "open" | "edit_customer" | "edit_shipping" | "copy_email" | "brief" | "archive" | "restore" | "delete";

function RowMenu({ row, onAction }: { row: Row; onAction: (a: RowAction) => void }) {
  const [open, setOpen] = useState(false);
  // Fixed position: the table scrolls sideways, which would clip a menu
  // positioned inside it.
  const [pos, setPos] = useState<React.CSSProperties>({});
  const ref = useRef<HTMLDivElement>(null);
  const toggle = (btn: HTMLButtonElement) => {
    if (open) return setOpen(false);
    const r = btn.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - r.right);
    const up = window.innerHeight - r.bottom < 300;
    setPos(up ? { right, bottom: window.innerHeight - r.top + 6 } : { right, top: r.bottom + 6 });
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const shut = () => setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    window.addEventListener("scroll", shut, true);
    window.addEventListener("resize", shut);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("scroll", shut, true);
      window.removeEventListener("resize", shut);
    };
  }, [open]);

  const archived = isArchived(row);
  const items: { a: RowAction; label: string; danger?: boolean }[] = [
    { a: "open", label: "Open order" },
    { a: "edit_customer", label: "Edit customer" },
    { a: "edit_shipping", label: "Edit shipping address" },
    { a: "copy_email", label: "Copy email" },
    ...(row.brief_path ? [{ a: "brief" as const, label: "Download brief PDF" }] : []),
    archived ? { a: "restore", label: "Restore from archive" } : { a: "archive", label: "Archive (hide)" },
    { a: "delete", label: "Delete permanently…", danger: true },
  ];
  return (
    <div ref={ref} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        aria-label="Order actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => toggle(e.currentTarget)}
        style={{ background: open ? A.raised : "none", border: `1px solid ${A.hair}`, color: A.dim, borderRadius: 6, padding: "6px 8px", cursor: "pointer", lineHeight: 0 }}
      >
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <div
          role="menu"
          style={{ position: "fixed", ...pos, zIndex: 70, minWidth: 230, background: A.raised, border: `1px solid ${A.hair}`, borderRadius: 8, padding: 6, boxShadow: "0 12px 32px rgba(0,0,0,0.5)" }}
        >
          {items.map((it, i) => (
            <button
              key={it.a}
              role="menuitem"
              type="button"
              onClick={() => {
                setOpen(false);
                onAction(it.a);
              }}
              style={{
                display: "block",
                width: "100%",
                textAlign: "left",
                background: "none",
                border: "none",
                borderTop: it.danger && i > 0 ? `1px solid ${A.hair}` : "none",
                color: it.danger ? A.red : A.ink,
                fontFamily: ADMIN_SANS,
                fontSize: 14,
                padding: "9px 12px",
                borderRadius: it.danger ? 0 : 4,
                cursor: "pointer",
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "rgba(243,238,230,0.06)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Table                                                                      */
/* -------------------------------------------------------------------------- */

const th: React.CSSProperties = {
  textAlign: "left",
  padding: "12px 14px",
  borderBottom: `1px solid ${A.hair}`,
  fontWeight: 600,
  fontSize: 13,
  color: A.mute,
  whiteSpace: "nowrap",
};
const td: React.CSSProperties = { padding: "14px", verticalAlign: "top" };

export function OrderTable({
  rows,
  emptyText,
  busyKey,
  onOpen,
  onNext,
  onAction,
}: {
  rows: Row[];
  emptyText: string;
  busyKey: string | null;
  onOpen: (r: Row) => void;
  onNext: (r: Row) => void;
  onAction: (r: Row, a: RowAction) => void;
}) {
  return (
    <div style={{ border: `1px solid ${A.hair}`, borderRadius: 8, overflowX: "auto", background: A.panel }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: ADMIN_SANS, fontSize: 15, color: A.ink, minWidth: 880 }}>
        <thead>
          <tr>
            <th style={th}>Order</th>
            <th style={th}>Frame</th>
            <th style={th}>Ship to</th>
            <th style={{ ...th, textAlign: "right" }}>Paid</th>
            <th style={th}>Stage</th>
            <th style={th}>Needs attention</th>
            <th style={{ ...th, width: 1 }}><span style={{ position: "absolute", left: -9999 }}>Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const issues = orderIssues(r);
            const archived = archivedAt(r);
            return (
              <tr
                key={r.id}
                onClick={() => onOpen(r)}
                style={{ borderBottom: `1px solid ${A.hair}`, cursor: "pointer", opacity: archived ? 0.7 : 1 }}
                onMouseEnter={(e) => (e.currentTarget.style.background = "rgba(209,174,102,0.06)")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              >
                <td style={td}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                    {r.case_no && (
                      <span title={String(r.case_no)} style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", color: A.gold, fontSize: 14, fontWeight: 600 }}>
                        #{caseShort(r.case_no)}
                      </span>
                    )}
                    <span style={{ fontWeight: 600 }}>{r.customer_name || "No name"}</span>
                    {r.environment && r.environment !== "live" && (
                      <span style={{ fontSize: 12, color: A.mute, border: `1px solid ${A.hair}`, borderRadius: 4, padding: "1px 6px" }}>{r.environment}</span>
                    )}
                    {archived && (
                      <span style={{ fontSize: 12, color: A.mute, border: `1px solid ${A.hair}`, borderRadius: 4, padding: "1px 6px" }}>Archived</span>
                    )}
                  </div>
                  <div style={{ color: A.dim, fontSize: 14, marginTop: 3 }}>{r.customer_email}</div>
                  <div style={{ color: A.mute, fontSize: 13, marginTop: 2 }}>{fmtDay(r.created_at)}</div>
                </td>
                <td style={td}>
                  <div>{frameShort(r.frame_name)}</div>
                  <div style={{ color: A.mute, fontSize: 13, marginTop: 3, maxWidth: 220 }}>{lensWithStrength(r) || "—"}</div>
                </td>
                <td style={{ ...td, whiteSpace: "nowrap" }}>
                  <div style={{ color: r.shipping_country ? A.ink : A.mute }}>{countryName(r.shipping_country)}</div>
                  {r.shipping_city && <div style={{ color: A.mute, fontSize: 13, marginTop: 3 }}>{r.shipping_city}</div>}
                </td>
                <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                  {fmtMoney(r.amount_cents, r.currency)}
                </td>
                <td style={td} onClick={(e) => e.stopPropagation()}>
                  {archived ? (
                    <span style={{ color: A.mute, fontSize: 14 }}>Archived {fmtDay(archived)}</span>
                  ) : (
                    <StageCell order={r} busy={busyKey === `stage:${r.id}`} onNext={() => onNext(r)} />
                  )}
                </td>
                <td style={{ ...td, maxWidth: 260 }}>
                  {issues.length === 0 ? (
                    <span style={{ color: A.green, fontSize: 14 }}>✓ Nothing missing</span>
                  ) : (
                    <div title={issues.map((i) => `• ${i}`).join("\n")}>
                      <span style={{ display: "inline-block", fontSize: 13, fontWeight: 600, color: A.red, border: `1px solid ${A.redLine}`, borderRadius: 999, padding: "2px 10px" }}>
                        {issues.length} to fix
                      </span>
                      <div style={{ color: A.red, fontSize: 13, marginTop: 5, lineHeight: 1.4, overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" }}>
                        {issues[0].replace(/ - .*$/, "")}
                        {issues.length > 1 ? ` +${issues.length - 1} more` : ""}
                      </div>
                    </div>
                  )}
                </td>
                <td style={{ ...td, whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                  <RowMenu row={r} onAction={(a) => onAction(r, a)} />
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={7} style={{ padding: 36, color: A.mute, textAlign: "center", fontSize: 15 }}>{emptyText}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Permanent delete                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Deleting removes the order, its photos, scans and files for good. The
 * operator types the order number, so a stray click can never do it; the
 * dialog points at Archive as the safe alternative.
 */
export function DeleteDialog({
  row,
  busy,
  onCancel,
  onArchive,
  onConfirm,
}: {
  row: Row;
  busy: boolean;
  onCancel: () => void;
  onArchive: () => void;
  onConfirm: () => void;
}) {
  const token = deleteConfirmToken(row);
  const [typed, setTyped] = useState("");
  const ok = typed.trim().toLowerCase() === token.toLowerCase();
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [busy, onCancel]);
  return (
    <div onClick={() => !busy && onCancel()} style={{ position: "fixed", inset: 0, background: "rgba(5,4,3,0.75)", display: "grid", placeItems: "center", padding: 16, zIndex: 90 }}>
      <div
        role="alertdialog"
        aria-labelledby="del-title"
        onClick={(e) => e.stopPropagation()}
        style={{ background: A.panel, border: `1px solid ${A.redLine}`, borderRadius: 10, padding: 24, width: "100%", maxWidth: 480, fontFamily: ADMIN_SANS, color: A.ink }}
      >
        <h2 id="del-title" style={{ fontSize: 20, margin: "0 0 10px", fontWeight: 600 }}>Delete this order for good?</h2>
        <p style={{ color: A.dim, fontSize: 15, lineHeight: 1.55, margin: "0 0 12px" }}>
          <strong style={{ color: A.ink }}>{row.customer_name || row.customer_email}</strong> · {row.case_no || "no order number"}
          <br />
          This removes the order with its photos, scans, files and history. It cannot be undone. Stripe payments are not refunded.
        </p>
        <p style={{ color: A.dim, fontSize: 15, lineHeight: 1.55, margin: "0 0 16px" }}>
          Just want it out of the list? <button type="button" onClick={onArchive} disabled={busy} style={{ background: "none", border: "none", color: A.gold, textDecoration: "underline", cursor: "pointer", fontSize: 15, padding: 0, fontFamily: ADMIN_SANS }}>Archive it instead</button> - you can restore it any time.
        </p>
        <label style={{ display: "block", fontSize: 14, color: A.dim, marginBottom: 6 }}>
          Type <code style={{ color: A.ink, background: A.raised, padding: "1px 6px", borderRadius: 4 }}>{token}</code> to confirm
        </label>
        <input
          autoFocus
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ok && !busy && onConfirm()}
          style={{ width: "100%", padding: "10px 12px", background: A.bg, border: `1px solid ${A.hair}`, borderRadius: 6, color: A.ink, fontSize: 15, fontFamily: ADMIN_SANS }}
        />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
          <button type="button" onClick={onCancel} disabled={busy} style={{ background: "none", border: `1px solid ${A.hair}`, color: A.dim, padding: "10px 16px", borderRadius: 6, fontSize: 14, cursor: "pointer" }}>
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!ok || busy}
            style={{ background: ok ? "#c4472f" : "rgba(196,71,47,0.3)", border: "none", color: "#fff", padding: "10px 16px", borderRadius: 6, fontSize: 14, fontWeight: 600, cursor: ok && !busy ? "pointer" : "not-allowed" }}
          >
            {busy ? "Deleting…" : "Delete permanently"}
          </button>
        </div>
      </div>
    </div>
  );
}
