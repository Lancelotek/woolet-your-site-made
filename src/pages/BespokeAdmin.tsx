import { BESPOKE_PRICES } from "@/content/bespokePrices";
import { renderAltFromParts } from "@/lib/bespoke-render-alt";
import { RenderCacheAdmin } from "@/components/admin/RenderCacheAdmin";
import { Fragment, useCallback, useEffect, useRef, useState, isValidElement } from "react";
import { Helmet } from "react-helmet-async";
import { useParams } from "react-router-dom";
import { Check, Copy } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { STAGE_LABELS, type BespokeStage } from "@/lib/bespoke-case";
import { bespokeOrderGaps, lensWithStrength, needsReadingStrength } from "@/lib/bespoke-gaps";
import { COUNTRY_CODES, countryLabel } from "@/data/shipping-countries";
import { exportShippingCsv, exportShippingXlsx } from "@/lib/bespoke-shipping-export";
import { crmErrorMessage, crmStageLabel, crmStageOf, SHIPPED_STAGE } from "@/lib/bespoke-crm";
import { PipelinePanel, UndoBar, type CrmEvent } from "@/components/admin/BespokeCrm";
import {
  A,
  ADMIN_SANS,
  DeleteDialog,
  OrderTable,
  OrderToolbar,
  type RowAction,
} from "@/components/admin/BespokeOrderList";
import { archivedAt, matchesSearch, orderInView, type OrderView } from "@/lib/bespoke-order-list";
import { BalancePanel } from "@/components/admin/BespokeBalance";
import { WorkshopFilesPanel } from "@/components/admin/BespokeWorkshopFiles";

const T = {
  bg: "#0b0a09",
  panel: "#141210",
  ink: "#efe9df",
  dim: "rgba(239,233,223,0.78)",
  mute: "rgba(239,233,223,0.56)",
  gold: "#c2a05a",
  hair: "rgba(239,233,223,0.10)",
};
const SANS = "'Barlow', 'Inter', -apple-system, sans-serif";
const SERIF = "'Cormorant Garamond', Georgia, serif";

interface Row {
  id: string;
  created_at: string;
  case_no: string | null;
  case_seq: number | null;
  stage: string | null;
  customer_email: string;
  customer_name: string | null;
  source: string | null;
  frame_name: string | null;
  front_code: string | null;
  temple_code: string | null;
  finish_id: string | null;
  lens_type: string | null;
  lens_tint_code: string | null;
  reading_strength_mode: string | null;
  reading_strength: string | null;
  reading_strength_left: string | null;
  reading_strength_right: string | null;
  engraving_text: string | null;
  amount_cents: number | null;
  currency: string | null;
  environment: string | null;
  measurements_submitted_at: string | null;
  session_ref: string | null;
  production_blocked: boolean;
  stripe_session_id: string;
  has_photo: boolean;
  has_tryon: boolean;
  consent_at: string | null;
  consent_withdrawn_at: string | null;
  shipping_submitted_at: string | null;
  shipping_city: string | null;
  shipping_country: string | null;
  [key: string]: unknown;
}

import { compareRepeatability, sortScans, type ScanRow } from "@/lib/scan-repeatability";
import { SCAN_SOURCE_LABEL } from "@/lib/fitlens-verify";

type OrderRecord = Record<string, unknown>;

interface Detail {
  order: OrderRecord;
  photo: OrderRecord | null;
  scan: OrderRecord | null;
  /** Every scan for this order, newest first. */
  scans?: OrderRecord[];
  /** Pipeline history, newest first. */
  crm_events?: CrmEvent[];
  files: {
    photo_url: string | null;
    vto_url: string | null;
    geometry_url: string | null;
    /** Strict side profile with a card on the cheek - nose-bridge height. */
    profile_url?: string | null;
    preview_url?: string | null;
  };
}

const fmtDate = (v?: string | null) =>
  v ? new Date(v).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—";

const fmtAmount = (cents?: number | null, currency?: string | null) =>
  cents == null ? "—" : `${(cents / 100).toFixed(2)} ${(currency ?? "usd").toUpperCase()}`;

const countryNames = new Intl.DisplayNames(["en"], { type: "region" });
const fmtCountry = (country?: string | null) => {
  if (!country) return "Not provided";
  const code = country.trim().toUpperCase();
  if (code.length !== 2) return country;
  return `${countryNames.of(code) ?? code} · ${code}`;
};

const mm = (v: unknown) => (v == null || v === "" ? "" : `${v} mm`);
const s = (v: unknown) => (v == null ? null : String(v));

const PW_KEY = "wlt_bespoke_admin_pw";
const STAGE_FILTER_KEY = "wlt_bespoke_stage_filter";
const VIEW_KEY = "wlt_bespoke_view";

export default function BespokeAdmin() {
  const { lang = "en" } = useParams();
  const [password, setPassword] = useState(() => {
    try {
      return localStorage.getItem(PW_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [authed, setAuthed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [tintFilter, setTintFilter] = useState("all");
  // The filter survives a reload: the console is usually reopened to carry on
  // with the same batch of orders.
  const [stageFilter, setStageFilter] = useState<number | "all">(() => {
    try {
      const raw = localStorage.getItem(STAGE_FILTER_KEY);
      if (!raw || raw === "all") return "all";
      const n = Number(raw);
      return n >= 1 && n <= SHIPPED_STAGE ? n : "all";
    } catch {
      return "all";
    }
  });
  const [undoState, setUndoState] = useState<
    { id: string; from: number; to: number; label: string } | null
  >(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [view, setView] = useState<OrderView>(() => {
    try {
      const v = localStorage.getItem(VIEW_KEY);
      return v === "shipped" || v === "archived" || v === "all" ? v : "active";
    } catch {
      return "active";
    }
  });
  const [query, setQuery] = useState("");
  const [adminTab, setAdminTab] = useState<"orders" | "settings">("orders");
  const [deleteTarget, setDeleteTarget] = useState<Row | null>(null);
  const [initialEdit, setInitialEdit] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* ignore */
    }
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem(STAGE_FILTER_KEY, String(stageFilter));
    } catch {
      /* ignore */
    }
  }, [stageFilter]);

  const visibleRows = rows.filter((r) => {
    const o = r as unknown as Record<string, unknown>;
    if (!orderInView(o, view)) return false;
    if (view !== "archived" && stageFilter !== "all" && crmStageOf(o) !== stageFilter) return false;
    if (tintFilter !== "all" && r.lens_tint_code !== tintFilter) return false;
    return matchesSearch(o, query);
  });
  const tintCodes = Array.from(
    new Set(rows.map((r) => r.lens_tint_code).filter((code): code is string => Boolean(code))),
  ).sort();

  // Keeps the row, the open detail view and the exports on the same numbers
  // after a stage moves — no reload needed.
  const applyOrderPatch = (id: string, patch: Record<string, unknown>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? ({ ...r, ...patch } as Row) : r)));
    setDetail((d) =>
      d && String(d.order.id) === id ? { ...d, order: { ...d.order, ...patch } } : d,
    );
  };

  const setStage = async (id: string, to: number) => {
    const { data, error: fnErr } = await supabase.functions.invoke("bespoke-crm-update", {
      body: { password, id, action: "stage", stage: to },
    });
    if (fnErr) throw fnErr;
    const payload = (data ?? {}) as Record<string, any>;
    if (payload.error) throw new Error(payload.error);
    applyOrderPatch(id, { ...(payload.patch ?? {}), crm_stage: to });
  };

  // Row shortcut. One click moves the order and offers a few seconds to take
  // it back. The last step needs a tracking number, so it opens the order.
  const quickNext = async (r: Row) => {
    const from = crmStageOf(r as Record<string, unknown>);
    const next = from + 1;
    if (next > SHIPPED_STAGE) return;
    if (next === SHIPPED_STAGE) {
      await openDetail(r.id);
      return;
    }
    setBusy(`stage:${r.id}`);
    setError(null);
    try {
      await setStage(r.id, next);
      setUndoState({
        id: r.id,
        from,
        to: next,
        label: `${r.customer_name || r.customer_email || "Order"} → ${crmStageLabel(next)}`,
      });
    } catch (err) {
      setError(crmErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const undoStage = async () => {
    if (!undoState) return;
    setUndoBusy(true);
    setError(null);
    try {
      await setStage(undoState.id, undoState.from);
      setUndoState(null);
    } catch (err) {
      setError(crmErrorMessage(err));
    } finally {
      setUndoBusy(false);
    }
  };

  const call = async (body: Record<string, unknown>) => {
    const { data, error: fnErr } = await supabase.functions.invoke("bespoke-admin-orders", {
      body: { password, ...body },
    });
    if (fnErr) throw fnErr;
    if (!data || (data as { error?: string }).error) {
      throw new Error((data as { error?: string })?.error || "Request failed");
    }
    return data as Record<string, unknown>;
  };

  // Confirmation happens in DeleteDialog (the operator types the order number).
  const deleteOrder = async (id: string) => {
    setBusy(`delete:${id}`);
    setError(null);
    try {
      await call({ action: "delete", id });
      setDeleteTarget(null);
      setDetail(null);
      setRows((prev) => prev.filter((r) => r.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusy(null);
    }
  };

  // Archive hides the order from the working lists; nothing is deleted and
  // Restore brings it straight back.
  const setArchived = async (r: Row, archive: boolean) => {
    setBusy(`archive:${r.id}`);
    setError(null);
    try {
      const data = await call({ action: "archive", id: r.id, archived: archive });
      applyOrderPatch(r.id, (data.patch as Record<string, unknown>) ?? {});
      if (archive) setDetail(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Archive failed");
    } finally {
      setBusy(null);
    }
  };

  const rowAction = async (r: Row, a: RowAction) => {
    if (a === "open") return openDetail(r.id);
    if (a === "edit_customer") return openDetail(r.id, "customer");
    if (a === "edit_shipping") return openDetail(r.id, "shipping");
    if (a === "copy_email") {
      try {
        await navigator.clipboard.writeText(r.customer_email);
      } catch {
        /* ignore */
      }
      return;
    }
    if (a === "brief") {
      return downloadBrief(password, r.id).catch((err) => setError(err instanceof Error ? err.message : "Download failed"));
    }
    if (a === "archive" || a === "restore") return setArchived(r, a === "archive");
    if (a === "delete") setDeleteTarget(r);
  };

  const closeDetail = useCallback(() => {
    setDetail(null);
    setInitialEdit(null);
  }, []);

  useEffect(() => {
    if (!detail || deleteTarget) return;
    const esc = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "Escape" && !(t && /input|textarea|select/i.test(t.tagName))) closeDetail();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [detail, deleteTarget, closeDetail]);

  const load = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const data = await call({ action: "list" });
      setRows((data.rows as Row[]) ?? []);
      setAuthed(true);
      try {
        localStorage.setItem(PW_KEY, password);
      } catch {
        /* ignore */
      }
    } catch (err) {
      try {
        localStorage.removeItem(PW_KEY);
      } catch {
        /* ignore */
      }
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (password && !authed) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Exports exactly the rows currently loaded in the panel.
  const exportShipping = async (format: "xlsx" | "csv") => {
    setBusy(format);
    setError(null);
    try {
      if (format === "csv") exportShippingCsv(rows);
      else await exportShippingXlsx(rows);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed");
    } finally {
      setBusy(null);
    }
  };

  const openDetail = async (id: string, edit: string | null = null) => {
    setInitialEdit(edit);
    setDetailBusy(true);
    setError(null);
    try {
      const data = await call({ action: "detail", id });
      setDetail(data as unknown as Detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load order");
    } finally {
      setDetailBusy(false);
    }
  };

  const reportData = (d: Detail) => {
    const o = d.order;
    const photo = d.photo;
    return {
      sessionId: String(o.stripe_session_id ?? ""),
      orderCreatedAt: s(o.created_at),
      frameName: s(o.frame_name),
      frontCode: s(o.front_code),
      templeCode: s(o.temple_code),
      finishId: s(o.finish_id),
      lensType: lensWithStrength(o as Record<string, any>),
      lensTint: s(o.lens_tint_code) ? (s(o.lens_type)?.match(/([^()]+ \((?:SUN|PH)-[A-Z0-9]+\))$/)?.[1]?.trim() ?? s(o.lens_tint_code)) : null,
      engravingText: s(o.engraving_text),
      amountLabel: fmtAmount(o.amount_cents as number | null, o.currency as string | null),
      customerRef: s(o.customer_email),
      requestedTempleLength: s((o.metadata as Record<string, unknown> | null)?.temple_length),
      aiPreviewUrl: d.files.preview_url ?? s(o.ai_preview_url),
      measurementRef: s((d.scans?.[0] ?? d.scan)?.measurement_ref),
      tryOnUrl: d.files.vto_url,
      shipping: {
        name: s(o.shipping_name),
        line1: s(o.shipping_line1),
        line2: s(o.shipping_line2),
        city: s(o.shipping_city),
        state: s(o.shipping_state),
        postalCode: s(o.shipping_postal_code),
        country: s(o.shipping_country),
        submittedAt: s(o.shipping_submitted_at),
      },
      consent: photo
        ? {
            grantedAt: s(photo.consent_at),
            withdrawnAt: s(photo.consent_withdrawn_at),

            version: s(photo.consent_version),
            locale: s(photo.consent_locale),
          }
        : null,
      measurements: {
        ai: {
          "Face width": mm(o.ai_face_width_mm),
          "Temple-to-temple": mm(o.ai_temple_to_temple_mm),
          "Frame bridge": mm(o.ai_bridge_width_mm),
          "Inner-canthal distance (face)": mm(o.ai_inner_canthal_mm),
          "Pupillary distance": mm(o.ai_pd_mm),

        },
        manual: {
          "Face width": mm(o.manual_face_width_mm),
          "Temple-to-temple": mm(o.manual_temple_to_temple_mm),
          "Bridge width": mm(o.manual_bridge_width_mm),
          "Pupillary distance": mm(o.manual_pd_mm),
          "Temple length": mm(o.manual_temple_length_mm),
          "Head circumference": mm(o.manual_head_circumference_mm),
          "Ear-to-ear over crown": mm(o.manual_ear_to_ear_mm),
        },
        aiNotes: s(o.ai_notes),
        manualNotes: s(o.manual_notes),
      },
    };
  };

  const downloadPdf = async (d: Detail) => {
    setBusy("pdf");
    try {
      const { downloadWorkshopReport } = await import("@/lib/bespoke-workshop-pdf");
      await downloadWorkshopReport(reportData(d));
    } catch (err) {
      setError(err instanceof Error ? err.message : "PDF failed");
    } finally {
      setBusy(null);
    }
  };

  // Re-renders the frame visualisation from the order's own specification and
  // refreshes the detail view so the new image reaches the workshop PDF.
  const renderPreview = async (d: Detail) => {
    setBusy("render");
    setError(null);
    try {
      await call({ action: "render_preview", id: String(d.order.id ?? "") });
      await openDetail(String(d.order.id ?? ""));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Render failed");
    } finally {
      setBusy(null);
    }
  };



  const downloadBundle = async (d: Detail) => {
    setBusy("zip");
    try {
      const [{ default: JSZip }, { buildWorkshopReportBlob }] = await Promise.all([
        import("jszip"),
        import("@/lib/bespoke-workshop-pdf"),
      ]);
      const zip = new JSZip();
      const ref = String(d.order.stripe_session_id ?? "order").slice(-12);
      zip.file(`workshop-report-${ref}.pdf`, await buildWorkshopReportBlob(reportData(d)));
      const add = async (url: string | null, name: string) => {
        if (!url) return;
        const res = await fetch(url);
        if (res.ok) zip.file(name, await res.blob());
      };
      await add(d.files.photo_url, `customer-photo-${ref}.jpg`);
      await add(d.files.vto_url, `on-face-${ref}.png`);
      await add(d.files.geometry_url, `geometry-${ref}.png`);
      await add(d.files.profile_url ?? null, `side-profile-${ref}.jpg`);
      zip.file(
        `order-data-${ref}.json`,
        JSON.stringify({ order: d.order, photo: d.photo, scan: d.scan }, null, 2),
      );
      const blob = await zip.generateAsync({ type: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `woolet-bespoke-${ref}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(a.href);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bundle failed");
    } finally {
      setBusy(null);
    }
  };

  const pill = (label: string, ok: boolean) => (
    <span
      style={{
        fontSize: 12,
        letterSpacing: "0.12em",
        textTransform: "uppercase",
        padding: "3px 8px",
        borderRadius: 2,
        border: `1px solid ${ok ? "rgba(194,160,90,0.5)" : T.hair}`,
        color: ok ? T.gold : T.mute,
      }}
    >
      {label}
    </span>
  );

  if (!authed) {
    return (
      <div style={{ minHeight: "100vh", background: T.bg, color: T.ink, fontFamily: SANS, display: "grid", placeItems: "center", padding: 24 }}>
        <Helmet>
          <title>Bespoke production — Woolet</title>
          <meta name="robots" content="noindex,nofollow" />
        </Helmet>
        <form onSubmit={load} style={{ width: "100%", maxWidth: 360, display: "grid", gap: 14 }}>
          <h1 style={{ fontFamily: SERIF, fontSize: 30, margin: 0 }}>Bespoke production</h1>
          <p style={{ color: T.dim, fontSize: 15, margin: 0 }}>Internal console — admin password required.</p>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Admin password"
            style={{ padding: "12px 14px", background: T.panel, border: `1px solid ${T.hair}`, color: T.ink, borderRadius: 2, fontFamily: SANS }}
          />
          {error && <div style={{ color: "#e2725b", fontSize: 14 }}>{error}</div>}
          <button
            type="submit"
            disabled={loading}
            style={{ padding: "12px 0", background: T.gold, color: "#1f1b16", border: "none", borderRadius: 2, fontWeight: 600, fontSize: 14, letterSpacing: "0.2em", textTransform: "uppercase", cursor: "pointer" }}
          >
            {loading ? "Checking…" : "Enter"}
          </button>
        </form>
      </div>
    );
  }

  const emptyText =
    rows.length === 0
      ? "No bespoke orders yet."
      : query
        ? `Nothing matches “${query}”.`
        : view === "archived"
          ? "The archive is empty."
          : "No orders here.";

  const navLink: React.CSSProperties = {
    color: A.mute, fontSize: 14, textDecoration: "none", fontFamily: ADMIN_SANS,
  };
  const topBtn = (primary = false): React.CSSProperties => ({
    background: primary ? A.gold : "none",
    border: primary ? "none" : `1px solid ${A.hair}`,
    color: primary ? "#1f1b16" : A.dim,
    padding: "9px 14px",
    borderRadius: 6,
    fontSize: 14,
    fontWeight: primary ? 600 : 500,
    fontFamily: ADMIN_SANS,
    cursor: "pointer",
  });

  return (
    <div style={{ minHeight: "100vh", background: T.bg, color: A.ink, fontFamily: ADMIN_SANS, fontSize: 15 }}>
      <Helmet>
        <title>Bespoke production — Woolet</title>
        <meta name="robots" content="noindex,nofollow" />
      </Helmet>

      <div style={{ maxWidth: 1320, margin: "0 auto", padding: "24px 20px 80px" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, marginBottom: 18, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 22, flexWrap: "wrap" }}>
            <h1 style={{ fontFamily: ADMIN_SANS, fontSize: 26, fontWeight: 650, margin: 0 }}>Bespoke orders</h1>
            <nav aria-label="Admin sections" style={{ display: "flex", gap: 16 }}>
              {(["orders", "settings"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setAdminTab(t)}
                  style={{ ...navLink, background: "none", border: "none", padding: 0, cursor: "pointer", color: adminTab === t ? A.gold : A.mute, fontWeight: adminTab === t ? 600 : 500 }}
                >
                  {t === "orders" ? "Orders" : "Prices & settings"}
                </button>
              ))}
              <a href={`/${lang}/admin/founders`} style={navLink}>Founder Edition →</a>
            </nav>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={() => void exportShipping("xlsx")} disabled={busy === "xlsx" || rows.length === 0} style={topBtn(true)}>
              {busy === "xlsx" ? "Building…" : "Export shipping (XLSX)"}
            </button>
            <button onClick={() => void exportShipping("csv")} disabled={busy === "csv" || rows.length === 0} style={topBtn()}>
              CSV
            </button>
            <button onClick={() => load()} style={topBtn()}>
              {loading ? "Loading…" : "Refresh"}
            </button>
          </div>
        </header>

        {error && (
          <div role="alert" style={{ color: A.red, fontSize: 15, margin: "0 0 16px", padding: "10px 14px", border: `1px solid ${A.redLine}`, borderRadius: 6 }}>
            {error}
          </div>
        )}

        {adminTab === "settings" ? (
          <div style={{ fontSize: 15 }}>
            <PricingBlock password={password} />
            <RenderCacheAdmin password={password} />
            <IntegrationSecretBlock password={password} />
          </div>
        ) : (
          <>
            <OrderToolbar
              rows={rows}
              view={view}
              onView={setView}
              stage={stageFilter}
              onStage={setStageFilter}
              query={query}
              onQuery={setQuery}
            />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, margin: "0 0 10px", flexWrap: "wrap" }}>
              <span role="status" style={{ color: A.mute, fontSize: 14 }}>
                {visibleRows.length} {visibleRows.length === 1 ? "order" : "orders"}
                {(stageFilter !== "all" || tintFilter !== "all" || query) && (
                  <>
                    {" · "}
                    <button
                      type="button"
                      onClick={() => { setStageFilter("all"); setTintFilter("all"); setQuery(""); }}
                      style={{ background: "none", border: "none", color: A.gold, textDecoration: "underline", cursor: "pointer", fontSize: 14, padding: 0, fontFamily: ADMIN_SANS }}
                    >
                      Clear filters
                    </button>
                  </>
                )}
              </span>
              {tintCodes.length > 0 && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, color: A.mute, fontSize: 14 }}>
                  Lens colour
                  <select aria-label="Filter by lens colour" value={tintFilter} onChange={(e) => setTintFilter(e.target.value)} style={{ background: A.panel, color: A.ink, border: `1px solid ${A.hair}`, padding: "7px 10px", borderRadius: 6, fontSize: 14 }}>
                    <option value="all">All colours</option>
                    {tintCodes.map((code) => (
                      <option key={code} value={code}>{code}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <OrderTable
              rows={visibleRows}
              emptyText={emptyText}
              busyKey={busy}
              onOpen={(r) => void openDetail(r.id)}
              onNext={(r) => void quickNext(r as Row)}
              onAction={(r, a) => void rowAction(r as Row, a)}
            />
          </>
        )}
      </div>

      {undoState && (
        <UndoBar
          label={undoState.label}
          busy={undoBusy}
          onUndo={() => void undoStage()}
          onDismiss={() => setUndoState(null)}
        />
      )}

      {deleteTarget && (
        <DeleteDialog
          row={deleteTarget}
          busy={busy === `delete:${deleteTarget.id}`}
          onCancel={() => setDeleteTarget(null)}
          onArchive={() => { const t = deleteTarget; setDeleteTarget(null); void setArchived(t, true); }}
          onConfirm={() => void deleteOrder(deleteTarget.id)}
        />
      )}

      {/* Order panel: slides in from the right like Shopify / Linear, the list
          stays visible behind it, Esc or a click outside closes it. */}
      {(detail || detailBusy) && (
        <div
          onClick={() => !detailBusy && closeDetail()}
          style={{ position: "fixed", inset: 0, background: "rgba(5,4,3,0.55)", zIndex: 60, display: "flex", justifyContent: "flex-end" }}
        >
          <aside
            role="dialog"
            aria-label="Order details"
            onClick={(e) => e.stopPropagation()}
            style={{ background: A.panel, borderLeft: `1px solid ${A.hair}`, width: "min(980px, 100vw)", height: "100%", overflowY: "auto", boxShadow: "-20px 0 50px rgba(0,0,0,0.45)" }}
          >
            {detailBusy || !detail ? (
              <div style={{ color: A.dim, padding: 28, fontSize: 15 }}>Loading order…</div>
            ) : (
              <DetailView
                detail={detail}
                password={password}
                initialEdit={initialEdit}
                onClose={closeDetail}
                onPdf={() => downloadPdf(detail)}
                onZip={() => downloadBundle(detail)}
                onRender={() => renderPreview(detail)}
                onOrderChange={(patch) => applyOrderPatch(String(detail.order.id), patch)}
                onArchive={(archive) => void setArchived(detail.order as Row, archive)}
                onDelete={() => setDeleteTarget(detail.order as Row)}
                busy={busy}
              />
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

/**
 * FitLens webhook signing secret. The environment variable is the preferred
 * home; this writes the database fallback row. The value is never read back —
 * only whether one is set and when it last changed.
 */
// ---------------------------------------------------------------------------
// Pricing: live Bespoke prices (table bespoke_pricing) and discount codes.
// A save is live in the configurator within seconds and in the next checkout.
// ---------------------------------------------------------------------------
interface PriceRow { key: string; label: string; amount_usd: number | string; updated_at: string }
interface CouponRow { code: string; percent_off: number; active: boolean; note: string | null }

const CODE_DEFAULTS: Record<string, number> = {
  "frame:base": BESPOKE_PRICES.frameUsd,
  "lens:plano": BESPOKE_PRICES.planoUsd,
  "lens:blue-light": BESPOKE_PRICES.blueLightUsd,
  "engraving": BESPOKE_PRICES.engravingUsd,
};

function PricingBlock({ password }: { password: string }) {
  const [prices, setPrices] = useState<PriceRow[] | null>(null);
  const [coupons, setCoupons] = useState<CouponRow[]>([]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [newCode, setNewCode] = useState({ code: "", percent: "", note: "" });

  const call = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMsg(null);
    const { data, error } = await supabase.functions.invoke("bespoke-pricing-admin", { body: { password, ...body } });
    setBusy(false);
    if (error || data?.error) {
      setMsg(data?.error ?? error?.message ?? "Request failed");
      return false;
    }
    setPrices(data.prices ?? []);
    setCoupons(data.coupons ?? []);
    setDraft(Object.fromEntries((data.prices ?? []).map((p: PriceRow) => [p.key, String(Number(p.amount_usd))])));
    return true;
  };

  useEffect(() => {
    if (password) void call({ action: "get" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [password]);

  const changed = (prices ?? []).filter((p) => draft[p.key] !== undefined && Number(draft[p.key]) !== Number(p.amount_usd));
  const offCode = (prices ?? []).filter((p) => CODE_DEFAULTS[p.key] !== undefined && Number(p.amount_usd) !== CODE_DEFAULTS[p.key]);
  const btn = { background: "none", border: `1px solid ${T.hair}`, color: T.dim, padding: "8px 12px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase" as const, cursor: "pointer" };
  const input = { padding: "8px 10px", background: T.bg, border: `1px solid ${T.hair}`, color: T.ink, borderRadius: 2, fontFamily: SANS, fontSize: 14 };

  return (
    <section style={{ marginBottom: 32, border: `1px solid ${T.hair}`, borderRadius: 3, background: T.panel, padding: 20, maxWidth: 720 }}>
      <h2 style={{ fontFamily: SERIF, fontSize: 22, margin: "0 0 6px" }}>Pricing</h2>
      <p style={{ color: T.dim, fontSize: 15, margin: "0 0 14px", lineHeight: 1.6 }}>
        Prices in USD. A save goes live at once: open configurators update within seconds and every new checkout charges the new price.
      </p>
      {prices === null ? (
        <p style={{ color: T.mute, fontSize: 15 }}>{msg ?? "Loading…"}</p>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 120px 150px", gap: "8px 12px", alignItems: "center" }}>
            {prices.map((p) => (
              <Fragment key={p.key}>
                <label htmlFor={`price-${p.key}`} style={{ fontSize: 14 }}>
                  {p.label} <span style={{ color: T.mute, fontSize: 13 }}>{p.key}</span>
                </label>
                <input
                  id={`price-${p.key}`}
                  inputMode="decimal"
                  value={draft[p.key] ?? ""}
                  onChange={(e) => setDraft((d) => ({ ...d, [p.key]: e.target.value }))}
                  style={{ ...input, textAlign: "right" }}
                />
                <span style={{ color: T.mute, fontSize: 13 }}>changed {fmtDate(p.updated_at)}</span>
              </Fragment>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={busy || changed.length === 0}
              onClick={() => void call({ action: "save_prices", prices: changed.map((p) => ({ key: p.key, amount_usd: draft[p.key] })) }).then((ok) => ok && setMsg("Saved - live now."))}
              style={{ background: T.gold, border: "none", color: "#1f1b16", padding: "10px 16px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase", fontWeight: 600, cursor: changed.length ? "pointer" : "not-allowed", opacity: changed.length ? 1 : 0.5 }}
            >
              {busy ? "Saving…" : changed.length ? `Save ${changed.length} price${changed.length > 1 ? "s" : ""}` : "No changes"}
            </button>
            {changed.length > 0 && (
              <button type="button" style={btn} onClick={() => setDraft(Object.fromEntries(prices.map((p) => [p.key, String(Number(p.amount_usd))])))}>
                Undo
              </button>
            )}
          </div>
          {offCode.length > 0 && (
            <p style={{ color: T.gold, fontSize: 14, marginTop: 12, lineHeight: 1.6 }}>
              Configurator and checkout use the new price. Site copy (FAQ, blog, Google schema, llms.txt) still prints{" "}
              {offCode.map((p) => `${p.label} $${CODE_DEFAULTS[p.key]}`).join(", ")} - update src/content/bespokePrices.ts and publish.
            </p>
          )}

          <h3 style={{ fontFamily: SERIF, fontSize: 18, margin: "24px 0 8px" }}>Discount codes</h3>
          {coupons.length === 0 && <p style={{ color: T.mute, fontSize: 15 }}>No codes.</p>}
          {coupons.map((c) => (
            <div key={c.code} style={{ display: "flex", gap: 10, alignItems: "center", padding: "6px 0", borderBottom: `1px solid ${T.hair}`, opacity: c.active ? 1 : 0.5 }}>
              <span style={{ fontFamily: "monospace", fontSize: 15, minWidth: 160 }}>{c.code}</span>
              <span style={{ fontSize: 15, minWidth: 60 }}>−{c.percent_off}%</span>
              <span style={{ color: T.mute, fontSize: 14, flex: 1 }}>{c.note ?? ""}</span>
              <button type="button" style={btn} disabled={busy} onClick={() => void call({ action: "save_coupon", coupon: { ...c, active: !c.active } })}>
                {c.active ? "Disable" : "Enable"}
              </button>
              <button
                type="button"
                style={btn}
                disabled={busy}
                onClick={() => { if (window.confirm(`Delete code ${c.code}?`)) void call({ action: "delete_coupon", code: c.code }); }}
              >
                Delete
              </button>
            </div>
          ))}
          <form
            style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}
            onSubmit={(e) => {
              e.preventDefault();
              void call({ action: "save_coupon", coupon: { code: newCode.code, percent_off: Number(newCode.percent), note: newCode.note, active: true } })
                .then((ok) => ok && setNewCode({ code: "", percent: "", note: "" }));
            }}
          >
            <input aria-label="New code" placeholder="CODE" value={newCode.code} onChange={(e) => setNewCode((n) => ({ ...n, code: e.target.value.toUpperCase() }))} style={{ ...input, width: 170, fontFamily: "monospace" }} />
            <input aria-label="Percent off" placeholder="% off" inputMode="numeric" value={newCode.percent} onChange={(e) => setNewCode((n) => ({ ...n, percent: e.target.value }))} style={{ ...input, width: 80 }} />
            <input aria-label="Note" placeholder="Note (optional)" value={newCode.note} onChange={(e) => setNewCode((n) => ({ ...n, note: e.target.value }))} style={{ ...input, flex: "1 1 160px" }} />
            <button type="submit" disabled={busy || !newCode.code || !newCode.percent} style={btn}>Add code</button>
          </form>
        </>
      )}
      {msg && prices !== null && <p style={{ color: T.dim, fontSize: 14, marginTop: 10 }}>{msg}</p>}
    </section>
  );
}

function IntegrationSecretBlock({ password }: { password: string }) {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<{ is_set: boolean; source: string; updated_at: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const call = async (action: "status" | "save", secret?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const { data, error } = await supabase.functions.invoke("bespoke-integration-secret", {
        body: { password, action, name: "fitlens_webhook_secret", value: secret },
      });
      if (error) throw error;
      if ((data as any)?.error) throw new Error((data as any).error);
      setStatus(data as any);
      if (action === "save") {
        setMsg("Saved. Copy this value to FitLens before leaving this page.");
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Failed");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void call("status");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyValue = async (secret = value) => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setMsg("Copied to clipboard.");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setMsg("Copy was blocked by the browser. Select the value and copy it manually.");
    }
  };

  const generate = () => {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const secret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    setValue(secret);
    setCopied(false);
    setMsg("Generated. Copy this exact value to FitLens, then save it here.");
  };

  return (
    <section style={{ marginTop: 40, border: `1px solid ${T.hair}`, borderRadius: 3, background: T.panel, padding: 20, maxWidth: 620 }}>
      <h2 style={{ fontFamily: SERIF, fontSize: 22, margin: "0 0 6px" }}>FitLens signing secret</h2>
      <p style={{ color: T.dim, fontSize: 15, margin: "0 0 14px", lineHeight: 1.6 }}>
        {status
          ? status.is_set
            ? `Set (${status.source}${status.updated_at ? `, last changed ${fmtDate(status.updated_at)}` : ""}). The value is never shown again.`
            : "Not set — FitLens cannot post measurements yet."
          : "Checking…"}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          placeholder="New secret"
          aria-label="FitLens signing secret"
          style={{ flex: "1 1 260px", padding: "10px 12px", background: T.bg, border: `1px solid ${T.hair}`, color: T.ink, borderRadius: 2, fontFamily: SANS }}
        />
        <button
          type="button"
          onClick={generate}
          style={{ background: "none", border: `1px solid ${T.hair}`, color: T.dim, padding: "10px 14px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase", cursor: "pointer" }}
        >
          Generate
        </button>
        <button
          type="button"
          disabled={!value}
          onClick={() => void copyValue()}
          aria-label="Copy FitLens signing secret"
          title="Copy secret"
          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7, background: "none", border: `1px solid ${T.hair}`, color: T.ink, padding: "10px 14px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase", cursor: value ? "pointer" : "not-allowed", opacity: value ? 1 : 0.45 }}
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          disabled={busy || value.trim().length < 16}
          onClick={() => void call("save", value.trim())}
          style={{ background: T.gold, border: "none", color: "#1f1b16", padding: "10px 16px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase", fontWeight: 600, cursor: "pointer" }}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {msg && <p style={{ color: T.dim, fontSize: 14, marginTop: 10 }}>{msg}</p>}
    </section>
  );
}

// wa.me needs the full international number. A number saved without a country
// code cannot be opened in WhatsApp, so say that instead of linking a wrong chat.
function whatsAppLink(phone: string | null | undefined) {
  const raw = (phone ?? "").trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (!raw.startsWith("+") || digits.length < 7) return "No country code - add it to open WhatsApp";
  return (
    <a href={`https://wa.me/${digits}`} target="_blank" rel="noopener noreferrer" style={{ color: T.ink, textDecoration: "underline" }}>
      Open chat
    </a>
  );
}

function Field({ label, value }: { label: string; value: unknown }) {

  return (
    <div style={{ borderTop: `1px solid ${A.hair}`, padding: "10px 0" }}>
      <div style={{ fontSize: 15, color: A.mute, marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: 15, color: A.ink, wordBreak: "break-word" }}>
        {/* Some callers pass a styled element (the case number), not text. */}
        {value == null || value === "" ? "—" : isValidElement(value) ? value : String(value)}
      </div>
    </div>
  );
}

function Group({ id, title, children, action }: { id?: string; title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section id={id} style={{ marginTop: 28, scrollMarginTop: 120 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, margin: "0 0 8px" }}>
        <h3 style={{ fontFamily: ADMIN_SANS, fontSize: 18, fontWeight: 600, margin: 0 }}>{title}</h3>
        {action}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 20px" }}>{children}</div>
    </section>
  );
}

type EditField = {
  key: string;
  label: string;
  kind?: "text" | "number" | "textarea" | "select";
  options?: { value: string; label: string }[];
  show?: (v: Record<string, string>) => boolean;
};

const SOURCE_OPTIONS = [
  "ChatGPT", "Other AI assistant (Perplexity, Gemini, Claude)", "Google", "Instagram", "TikTok", "Facebook", "Friend", "Other",
].map((s) => ({ value: s, label: s }));
const COUNTRY_OPTIONS = COUNTRY_CODES.map((c) => ({ value: c, label: `${countryLabel(c)} (${c})` }));
const READING_MODE_OPTIONS = [
  { value: "same", label: "Same both eyes" },
  { value: "different", label: "Different per eye" },
  { value: "confirm_later", label: "Confirm later" },
];
const isReading = (v: Record<string, string>) => /reading/i.test(v.lens_type ?? "");

const EDIT_SECTIONS: Record<string, EditField[]> = {
  customer: [
    { key: "customer_name", label: "Name" },
    { key: "customer_email", label: "Email" },
    { key: "source", label: "Discovery source", kind: "select", options: SOURCE_OPTIONS },
  ],
  specification: [
    { key: "frame_name", label: "Pattern" },
    { key: "front_code", label: "Front acetate" },
    { key: "temple_code", label: "Temple acetate" },
    { key: "finish_id", label: "Finish" },
    { key: "lens_type", label: "Lenses" },
    { key: "lens_tint_code", label: "Lens colour code" },
    { key: "engraving_text", label: "Engraving" },
    { key: "reading_strength_mode", label: "Reading strength mode", kind: "select", options: READING_MODE_OPTIONS, show: isReading },
    { key: "reading_strength", label: "Reading strength", show: isReading },
    { key: "reading_strength_left", label: "Reading strength left", show: isReading },
    { key: "reading_strength_right", label: "Reading strength right", show: isReading },
  ],
  form: [
    { key: "ai_face_width_mm", label: "Face width (mm)", kind: "number" },
    { key: "ai_temple_to_temple_mm", label: "Temple-to-temple (mm)", kind: "number" },
    { key: "ai_bridge_width_mm", label: "Frame bridge (mm)", kind: "number" },
    { key: "ai_inner_canthal_mm", label: "Inner-canthal distance (mm)", kind: "number" },
    { key: "ai_pd_mm", label: "Pupillary distance (mm)", kind: "number" },
    { key: "ai_notes", label: "Notes", kind: "textarea" },
  ],
  manual: [
    { key: "manual_face_width_mm", label: "Face width (mm)", kind: "number" },
    { key: "manual_temple_to_temple_mm", label: "Temple-to-temple (mm)", kind: "number" },
    { key: "manual_bridge_width_mm", label: "Bridge of best-fitting glasses (mm)", kind: "number" },
    { key: "manual_pd_mm", label: "Pupillary distance (mm)", kind: "number" },
    { key: "manual_temple_length_mm", label: "Temple length (mm)", kind: "number" },
    { key: "manual_head_circumference_mm", label: "Head circumference (mm)", kind: "number" },
    { key: "manual_ear_to_ear_mm", label: "Ear-to-ear over crown (mm)", kind: "number" },
    { key: "manual_notes", label: "Notes", kind: "textarea" },
  ],
  shipping: [
    { key: "shipping_name", label: "Recipient" },
    { key: "shipping_phone", label: "Phone" },
    { key: "shipping_line1", label: "Street" },
    { key: "shipping_line2", label: "Apartment / floor" },
    { key: "shipping_city", label: "City" },
    { key: "shipping_state", label: "State / province" },
    { key: "shipping_postal_code", label: "Postal code" },
    { key: "shipping_country", label: "Country", kind: "select", options: COUNTRY_OPTIONS },
  ],
};

const editBtn: React.CSSProperties = {
  background: "none", color: A.gold, border: "1px solid rgba(209,174,102,0.5)", padding: "6px 14px",
  borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer", fontFamily: ADMIN_SANS,
};
const inputStyle: React.CSSProperties = {
  width: "100%", padding: "8px 10px", background: T.bg, border: `1px solid ${T.hair}`, color: T.ink,
  borderRadius: 6, fontFamily: ADMIN_SANS, fontSize: 15, marginTop: 4,
};

function EditForm({
  section, order, password, onSaved, onCancel,
}: {
  section: string;
  order: Record<string, any>;
  password: string;
  onSaved: (patch: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const fields = EDIT_SECTIONS[section];
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, order[f.key] == null ? "" : String(order[f.key])])),
  );
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [bad, setBad] = useState<string[]>([]);
  const ctx = { ...Object.fromEntries(Object.entries(order).map(([k, v]) => [k, v == null ? "" : String(v)])), ...vals };

  const save = async () => {
    setSaving(true); setErr(null); setBad([]);
    try {
      const { data, error } = await supabase.functions.invoke("bespoke-admin-orders", {
        body: { password, action: "edit", id: order.id, section, values: vals },
      });
      const payload = (data ?? {}) as Record<string, any>;
      if (error || payload.error) {
        let body: any = payload;
        try { body = (error as any)?.context ? await (error as any).context.json() : payload; } catch { /* ignore */ }
        if (body?.fields) { setBad(body.fields); setErr("Check the highlighted fields."); }
        else setErr("Save failed - try again.");
        return;
      }
      onSaved(payload.patch ?? {});
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {fields.filter((f) => !f.show || f.show(ctx)).map((f) => {
        const style = { ...inputStyle, borderColor: bad.includes(f.key) ? "#e2725b" : T.hair };
        const set = (v: string) => setVals((p) => ({ ...p, [f.key]: v }));
        return (
          <label key={f.key} style={{ borderTop: `1px solid ${T.hair}`, padding: "8px 0", display: "block", gridColumn: f.kind === "textarea" ? "1 / -1" : undefined }}>
            <span style={{ fontSize: 12, letterSpacing: "0.16em", textTransform: "uppercase", color: T.mute }}>{f.label}</span>
            {f.kind === "select" ? (
              <select value={vals[f.key]} onChange={(e) => set(e.target.value)} style={style} name={f.key}>
                <option value="">-</option>
                {f.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            ) : f.kind === "textarea" ? (
              <textarea value={vals[f.key]} onChange={(e) => set(e.target.value)} rows={3} maxLength={2000} style={style} name={f.key} />
            ) : (
              <input
                type={f.kind === "number" ? "number" : f.key === "customer_email" ? "email" : "text"}
                step={f.kind === "number" ? "0.1" : undefined}
                value={vals[f.key]}
                onChange={(e) => set(e.target.value)}
                maxLength={200}
                style={style}
                name={f.key}
              />
            )}
          </label>
        );
      })}
      <div style={{ gridColumn: "1 / -1", display: "flex", gap: 10, alignItems: "center", padding: "10px 0" }}>
        <button onClick={() => void save()} disabled={saving} style={{ ...editBtn, background: T.gold, color: "#1f1b16", border: "none", fontWeight: 600 }}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button onClick={onCancel} disabled={saving} style={{ ...editBtn, color: T.dim, borderColor: T.hair }}>Cancel</button>
        {err && <span style={{ color: "#e2725b", fontSize: 14 }}>{err}</span>}
      </div>
    </>
  );
}

function ScansBlock({ scans }: { scans: ScanRow[] }) {
  if (!scans.length) return null;
  const ordered = sortScans(scans);
  const rep = compareRepeatability(ordered);
  const verdict = rep.kind === "compared" ? rep.verdict : null;
  return (
    <section style={{ marginTop: 22 }}>
      <h3 style={{ fontFamily: SERIF, fontSize: 20, margin: "0 0 8px" }}>
        Measurements · {ordered.length}
      </h3>
      <p
        style={{
          margin: "0 0 12px",
          fontSize: 15,
          lineHeight: 1.7,
          color: verdict === "disagree" ? "#e2725b" : T.dim,
          fontWeight: verdict === "disagree" ? 600 : 400,
        }}
      >
        {rep.line}
      </p>
      <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {ordered.map((sc, i) => (
          <li
            key={(sc.measurement_ref ?? sc.scan_id ?? String(i)) as string}
            style={{
              borderTop: `1px solid ${T.hair}`,
              padding: "10px 0",
              fontSize: 15,
              color: T.dim,
              lineHeight: 1.7,
            }}
          >
            <strong style={{ color: T.ink, letterSpacing: "0.06em" }}>
              {sc.measurement_ref ?? "—"}
            </strong>
            {" · "}
            {sc.created_at ? fmtDate(sc.created_at) : "—"}
            {" · "}
            {SCAN_SOURCE_LABEL[(sc.source ?? "") as keyof typeof SCAN_SOURCE_LABEL] ?? sc.source ?? "—"}
            {" · "}
            {sc.status ?? "—"}
            {" · "}
            {sc.temple_to_temple_mm != null ? `temple-to-temple ${sc.temple_to_temple_mm} mm` : "no fit measurement"}
          </li>
        ))}
      </ul>
    </section>
  );
}

const DETAIL_SECTIONS = [
  { id: "sec-timeline", label: "Timeline" },
  { id: "sec-payment", label: "Payment" },
  { id: "sec-files", label: "Workshop files" },
  { id: "sec-customer", label: "Customer" },
  { id: "sec-spec", label: "Specification" },
  { id: "sec-measure", label: "Measurements" },
  { id: "sec-shipping", label: "Shipping" },
  { id: "sec-photos", label: "Photos & consent" },
];

function DetailView({
  detail, password, initialEdit, onClose, onPdf, onZip, onRender, onOrderChange, onArchive, onDelete, busy,
}: {
  detail: Detail;
  password: string;
  initialEdit?: string | null;
  onClose: () => void;
  onArchive: (archive: boolean) => void;
  onPdf: () => void;
  onZip: () => void;
  onRender: () => void;
  onOrderChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
  busy: string | null;
}) {
  const o = detail.order as Record<string, any>;
  const p = detail.photo as Record<string, any> | null;
  const consentState = !p ? "Not recorded" : p.consent_withdrawn_at ? "Withdrawn" : "Granted";
  const gaps = bespokeOrderGaps(o);
  const [editing, setEditing] = useState<string | null>(initialEdit ?? null);
  const archived = archivedAt(o);

  // Opened from the row menu straight into an edit form: bring it into view.
  useEffect(() => {
    if (!initialEdit) return;
    const id = initialEdit === "shipping" ? "sec-shipping" : "sec-customer";
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
  }, [initialEdit]);

  const headBtn = (tone: "plain" | "danger" = "plain"): React.CSSProperties => ({
    background: "none",
    border: `1px solid ${tone === "danger" ? A.redLine : A.hair}`,
    color: tone === "danger" ? A.red : A.dim,
    padding: "8px 14px",
    borderRadius: 6,
    fontSize: 14,
    fontFamily: ADMIN_SANS,
    cursor: "pointer",
  });

  return (
    <div style={{ fontFamily: ADMIN_SANS }}>
      {/* Sticky header: who, which order, and every action - always in reach
          however far down the panel you scroll. */}
      <div style={{ position: "sticky", top: 0, zIndex: 5, background: A.panel, borderBottom: `1px solid ${A.hair}`, padding: "18px 24px 0" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
              <h2 style={{ fontSize: 22, fontWeight: 650, margin: 0 }}>{o.customer_name || o.customer_email || "Bespoke order"}</h2>
              {o.case_no && <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", color: A.gold, fontSize: 15 }}>{o.case_no}</span>}
              {archived && <span style={{ fontSize: 15, color: A.mute, border: `1px solid ${A.hair}`, borderRadius: 4, padding: "1px 8px" }}>Archived</span>}
            </div>
            <div style={{ color: A.mute, fontSize: 14, marginTop: 4 }}>
              {o.frame_name || "Bespoke"} · {fmtDate(o.created_at)} · {crmStageLabel(crmStageOf(o))}
              {o.environment && o.environment !== "live" ? ` · ${o.environment}` : ""}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={() => onArchive(!archived)} disabled={busy !== null} style={headBtn()}>
              {busy?.startsWith("archive:") ? "Saving…" : archived ? "Restore" : "Archive"}
            </button>
            <button onClick={onDelete} disabled={busy !== null} style={headBtn("danger")}>
              Delete…
            </button>
            <button onClick={onClose} aria-label="Close order" style={headBtn()}>Close ✕</button>
          </div>
        </div>
        <nav aria-label="Order sections" style={{ display: "flex", gap: 4, overflowX: "auto", marginTop: 14 }}>
          {DETAIL_SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              onClick={() => document.getElementById(sec.id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
              style={{ background: "none", border: "none", borderBottom: "2px solid transparent", color: A.dim, fontSize: 14, fontFamily: ADMIN_SANS, padding: "8px 10px", whiteSpace: "nowrap", cursor: "pointer" }}
            >
              {sec.label}
            </button>
          ))}
        </nav>
      </div>

      <div style={{ padding: "8px 24px 48px" }}>
      {gaps.length > 0 && (
        <section style={{ marginTop: 16, padding: "12px 16px", border: `1px solid ${A.redLine}`, borderRadius: 8, background: "rgba(239,138,115,0.07)" }}>
          <h3 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 6px", color: A.red }}>
            On hold · {gaps.length} to fix before shipping
          </h3>
          <ul style={{ margin: 0, paddingLeft: 18, color: A.dim, fontSize: 15, lineHeight: 1.6 }}>
            {gaps.map((g) => <li key={g}>{g}</li>)}
          </ul>
        </section>
      )}

      <div style={{ display: "flex", gap: 10, marginTop: 16, flexWrap: "wrap" }}>
        <button onClick={onRender} disabled={busy !== null} style={{ background: "none", color: T.dim, border: `1px solid ${T.hair}`, padding: "11px 18px", borderRadius: 2, fontSize: 13, letterSpacing: "0.18em", textTransform: "uppercase", cursor: "pointer" }}>
          {busy === "render" ? "Rendering…" : detail.files.preview_url ? "Re-render frame image" : "Generate frame image"}
        </button>

        <button onClick={onPdf} disabled={busy !== null} style={{ background: T.gold, color: "#1f1b16", border: "none", padding: "11px 18px", borderRadius: 2, fontSize: 13, letterSpacing: "0.18em", textTransform: "uppercase", fontWeight: 600, cursor: "pointer" }}>
          {busy === "pdf" ? "Building…" : "Workshop PDF"}
        </button>
        <button onClick={onZip} disabled={busy !== null} style={{ background: "none", color: T.gold, border: `1px solid rgba(194,160,90,0.45)`, padding: "11px 18px", borderRadius: 2, fontSize: 13, letterSpacing: "0.18em", textTransform: "uppercase", cursor: "pointer" }}>
          {busy === "zip" ? "Packing…" : "Download bundle (ZIP)"}
        </button>
      </div>

      {/* The timeline comes first: it is the one place that says what is done,
          when, and what is next. */}
      <div id="sec-timeline" style={{ scrollMarginTop: 120 }} />
      <PipelinePanel
        order={o}
        password={password}
        photo={p}
        initialEvents={detail.crm_events ?? []}
        onOrderChange={onOrderChange}
      />

      <div id="sec-payment" style={{ scrollMarginTop: 120 }} />
      <BalancePanel order={{ id: String(o.id) }} password={password} onOrderChange={onOrderChange} />

      <div id="sec-files" style={{ scrollMarginTop: 120 }} />
      <WorkshopFilesPanel orderId={String(o.id)} password={password} modelSentAt={(o.model_sent_at as string | null) ?? null} />

      <Group title="Case">
        <Field
          label="Case number"
          value={
            o.case_no ? (
              <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", color: T.gold, letterSpacing: "0.06em" }}>
                {o.case_no}
              </span>
            ) : (
              "Not assigned"
            )
          }
        />
        {/* Legacy alias — kept visible here only, so older paperwork and
            MailerLite records still match. */}
        <Field label="Legacy reference" value={`WLT-${String(o.id).slice(0, 8).toUpperCase()}`} />
      </Group>

      <BriefBlock order={o} password={password} onOrderChange={onOrderChange} />

      <InterviewBlock order={o} password={password} onOrderChange={onOrderChange} />

      <Group id="sec-customer" title="Customer" action={editing === null ? <button type="button" style={editBtn} onClick={() => setEditing("customer")}>Edit</button> : null}>
        {editing === "customer" ? <EditForm section="customer" order={o} password={password} onCancel={() => setEditing(null)} onSaved={(patch) => { onOrderChange(patch); setEditing(null); }} /> : <>
        <Field label="Name" value={o.customer_name} />
        <Field label="Discovery source" value={o.source || "Not provided"} />
        <Field label="Email" value={o.customer_email} />
        <Field label={o.payment_plan === "deposit" ? "Deposit paid" : "Paid"} value={fmtAmount(o.amount_cents, o.currency)} />
        <Field label="Stripe session" value={o.stripe_session_id} />
        </>}
      </Group>

      <Group id="sec-spec" title="Specification" action={editing === null ? <button type="button" style={editBtn} onClick={() => setEditing("specification")}>Edit</button> : null}>
        {editing === "specification" ? <EditForm section="specification" order={o} password={password} onCancel={() => setEditing(null)} onSaved={(patch) => { onOrderChange(patch); setEditing(null); }} /> : <>
        <Field label="Pattern" value={o.frame_name} />
        <Field label="Front acetate" value={o.front_code} />
        <Field label="Temple acetate" value={o.temple_code} />
        <Field label="Finish" value={o.finish_id} />
        <Field label="Lenses" value={lensWithStrength(o as Record<string, any>)} />
        <Field label="Lens colour code" value={o.lens_tint_code} />
        {needsReadingStrength(o as Record<string, any>) && (
          <div
            className="inline-flex items-center px-2 py-1 text-[11px] uppercase tracking-[0.14em]"
            style={{ background: "rgba(217,145,32,0.14)", color: "#D99120", border: "1px solid rgba(217,145,32,0.4)" }}
          >
            Reading strength to confirm
          </div>
        )}
        <Field label="Engraving" value={o.engraving_text} />
        <Field label="Temple length" value={(o.metadata as any)?.temple_length} />
        </>}
      </Group>

      <Group id="sec-measure" title="Measurements from the form" action={editing === null ? <button type="button" style={editBtn} onClick={() => setEditing("form")}>Edit</button> : null}>
        {editing === "form" ? <EditForm section="form" order={o} password={password} onCancel={() => setEditing(null)} onSaved={(patch) => { onOrderChange(patch); setEditing(null); }} /> : <>
        <Field label="Face width" value={mm(o.ai_face_width_mm)} />
        <Field label="Temple-to-temple" value={mm(o.ai_temple_to_temple_mm)} />
        <Field label="Frame bridge" value={mm(o.ai_bridge_width_mm)} />
        <Field label="Inner-canthal distance (face)" value={mm(o.ai_inner_canthal_mm)} />
        <Field label="Pupillary distance" value={mm(o.ai_pd_mm)} />
        <Field label="Notes" value={o.ai_notes} />
        <p className="col-span-full text-[11px] leading-relaxed text-cream-dim/60">
          Inner-canthal distance is eye corner to eye corner — not nose width at the pads,
          not the frame bridge (DBL), and not an approved production dimension.
        </p>
        </>}
      </Group>

      {/* Typed before the inner-canthal split existed — nobody knows which
          measurement the customer took, so flag it instead of moving it. */}
      {o.ai_bridge_width_mm != null && new Date(o.created_at as string) < new Date("2026-09-20") && (
        <p
          style={{
            marginTop: 10,
            padding: "10px 12px",
            border: "1px solid rgba(226,114,91,0.45)",
            background: "rgba(226,114,91,0.08)",
            color: "#e2725b",
            fontSize: 15,
            lineHeight: 1.6,
          }}
        >
          Bridge value predates the inner-canthal split - confirm with the customer before cutting.
        </p>
      )}

      <Group title="Measured by hand" action={editing === null ? <button type="button" style={editBtn} onClick={() => setEditing("manual")}>Edit</button> : null}>
        {editing === "manual" ? <EditForm section="manual" order={o} password={password} onCancel={() => setEditing(null)} onSaved={(patch) => { onOrderChange(patch); setEditing(null); }} /> : <>
        <Field label="Face width" value={mm(o.manual_face_width_mm)} />
        <Field label="Temple-to-temple" value={mm(o.manual_temple_to_temple_mm)} />
        <Field label="Bridge of best-fitting glasses" value={mm(o.manual_bridge_width_mm)} />
        <Field label="Pupillary distance" value={mm(o.manual_pd_mm)} />
        <Field label="Temple length" value={mm(o.manual_temple_length_mm)} />
        <Field label="Head circumference" value={mm(o.manual_head_circumference_mm)} />
        <Field label="Ear-to-ear over crown" value={mm(o.manual_ear_to_ear_mm)} />
        <Field label="Notes" value={o.manual_notes} />
        <Field label="Submitted" value={o.measurements_submitted_at ? fmtDate(o.measurements_submitted_at) : "Not submitted yet"} />
        </>}
      </Group>


      <ScansBlock scans={(detail.scans ?? (detail.scan ? [detail.scan] : [])) as ScanRow[]} />

      <Group id="sec-shipping" title="Shipping address" action={editing === null ? <button type="button" style={editBtn} onClick={() => setEditing("shipping")}>Edit</button> : null}>
        {editing === "shipping" ? <EditForm section="shipping" order={o} password={password} onCancel={() => setEditing(null)} onSaved={(patch) => { onOrderChange(patch); setEditing(null); }} /> : <>
        <Field label="Recipient" value={o.shipping_name} />
        <Field label="Phone" value={o.shipping_phone} />
        <Field label="WhatsApp" value={whatsAppLink(o.shipping_phone)} />
        <Field label="Street" value={o.shipping_line1} />
        <Field label="Apartment / floor" value={o.shipping_line2} />
        <Field label="City" value={o.shipping_city} />
        <Field label="State / province" value={o.shipping_state} />
        <Field label="Postal code" value={o.shipping_postal_code} />
        <Field label="Country" value={o.shipping_country} />
        <Field
          label="Confirmed by customer"
          value={o.shipping_submitted_at ? fmtDate(o.shipping_submitted_at as string) : "No address"}
        />
        <Field
          label="Shipping consent"
          value={o.shipping_consent_at ? `${fmtDate(o.shipping_consent_at as string)} · ${o.shipping_consent_version ?? ""}` : "Not given"}
        />
        {o.shipping_admin_edited_at && (!o.shipping_submitted_at || o.shipping_admin_edited_at > o.shipping_submitted_at) && (
          <Field label="Edited by admin" value={fmtDate(o.shipping_admin_edited_at as string)} />
        )}
        <ShippingLink order={o} />
        </>}
      </Group>

      <MeasureInviteBlock order={o} password={password} />

      <DispatchBlock order={o} password={password} />

      <Group id="sec-photos" title="Photo & consent">

        <Field label="Consent" value={consentState} />
        <Field label="Consent given" value={p?.consent_at ? fmtDate(p.consent_at) : "—"} />
        <Field label="Consent withdrawn" value={p?.consent_withdrawn_at ? fmtDate(p.consent_withdrawn_at) : "—"} />
        <Field label="Consent version" value={p?.consent_version} />
        <Field
          label="Face preview (AI) consent"
          value={
            o.preview_consent_at && !p?.consent_withdrawn_at
              ? `${fmtDate(o.preview_consent_at as string)} · ${o.preview_consent_version ?? ""} · given at checkout`
              : p?.preview_consent_at && !p?.consent_withdrawn_at
                ? `${fmtDate(p.preview_consent_at)} · ${p.preview_consent_version ?? ""}`
                : "Not given - do not send this photo to an image service"
          }
        />
        <Field label="Language shown" value={p?.consent_locale} />
        <Field label="Photo vs scan difference" value={p?.delta_mm != null ? `${p.delta_mm} mm` : "—"} />
        <Field label="Production" value={o.production_blocked ? "Paused — fit needs review" : "Clear"} />
      </Group>

      {(detail.files.photo_url || detail.files.vto_url || detail.files.profile_url || detail.files.preview_url || o.ai_preview_url) && (
        <section style={{ marginTop: 22 }}>
          <h3 style={{ fontFamily: ADMIN_SANS, fontSize: 18, fontWeight: 600, margin: "0 0 10px" }}>Images</h3>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {[
              { url: (detail.files.preview_url ?? o.ai_preview_url) as string | null, label: "Frame preview", alt: renderAltFromParts({ shape: o.frame_name, front: o.front_code, temple: o.temple_code, finish: o.finish_id, lensType: o.lens_type, lensTint: o.lens_tint_code }) },
              { url: detail.files.photo_url, label: "Customer photo" },
              { url: detail.files.profile_url ?? null, label: "Side profile (nose bridge)" },
              { url: detail.files.vto_url, label: "On the face" },
              { url: detail.files.geometry_url, label: "Geometry" },
            ]
              .filter((i) => i.url)
              .map((i) => (
                <figure key={i.label} style={{ margin: 0, width: 190 }}>
                  <img src={i.url as string} alt={(i as { alt?: string }).alt ?? i.label} style={{ width: "100%", borderRadius: 3, border: `1px solid ${T.hair}`, background: "#efe9df" }} />
                  <figcaption style={{ fontSize: 15, color: A.mute, marginTop: 6 }}>{i.label}</figcaption>
                </figure>
              ))}
          </div>
        </section>
      )}
      </div>
    </div>
  );
}

// One-time measurement invitations. The link is shown once, here, for the
// operator to copy; the database only ever holds its hash.
function ShippingLink({ order }: { order: Record<string, any> }) {
  const [copied, setCopied] = useState(false);
  if (!order.case_no || !order.shipping_token) {
    return <Field label="Shipping form link" value="Needs a case number" />;
  }
  const url = `https://woolet.co/en/bespoke/shipping?ref=${encodeURIComponent(order.case_no)}&t=${order.shipping_token}`;
  return (
    <div style={{ borderTop: `1px solid ${T.hair}`, padding: "8px 0", gridColumn: "1 / -1" }}>
      <div style={{ fontSize: 12, letterSpacing: "0.16em", textTransform: "uppercase", color: T.mute }}>Shipping form link</div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 4, flexWrap: "wrap" }}>
        <code style={{ fontSize: 14, color: T.ink, wordBreak: "break-all", flex: "1 1 320px" }}>{url}</code>
        <button
          type="button"
          onClick={async () => {
            await navigator.clipboard.writeText(url);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          }}
          style={{ background: "none", border: `1px solid rgba(194,160,90,0.45)`, color: T.gold, padding: "7px 12px", borderRadius: 2, fontSize: 13, letterSpacing: "0.14em", textTransform: "uppercase", cursor: "pointer" }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

const BRIEF_MAX = 15 * 1024 * 1024;

const BRIEF_ERRORS: Record<string, string> = {
  pdf_only: "Only PDF files can be uploaded.",
  too_large: "The PDF is larger than 15 MB.",
  no_brief: "No production brief uploaded yet.",
  upload_missing: "The upload did not finish. Try again.",
};

async function briefCall(password: string, body: Record<string, unknown>) {
  const { data, error } = await supabase.functions.invoke("bespoke-admin-orders", { body: { password, ...body } });
  const code = (data as { error?: string } | null)?.error;
  if (code) throw new Error(BRIEF_ERRORS[code] ?? code);
  if (error) throw error;
  return data as Record<string, any>;
}

async function downloadBrief(password: string, id: string) {
  const data = await briefCall(password, { action: "brief_download", id });
  if (!data.url) throw new Error("Could not create a download link.");
  const a = document.createElement("a");
  a.href = data.url;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---- Fitting interview (Calendly) + the customer's reference glasses.
// Sizes come from the temple digits (exact); brand/model/front width come from
// an AI lookup and are labelled unverified until checked by hand.
function InterviewBlock({
  order, password, onOrderChange,
}: {
  order: Record<string, any>;
  password: string;
  onOrderChange: (patch: Record<string, unknown>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const g = (order.reference_glasses ?? null) as Record<string, any> | null;
  const answers = Array.isArray(order.interview_answers) ? (order.interview_answers as { question: string; answer: string | null }[]) : [];
  if (!order.interview_at && !order.reference_glasses_raw && answers.length === 0) return null;

  const orderedTemple = Number(String((order.metadata as any)?.temple_length ?? "").replace(/[^\d.]/g, "")) || null;
  const faceWidth = (order.manual_face_width_mm ?? order.ai_face_width_mm) as number | null;
  const flags: string[] = [];
  if (g?.temple_mm && orderedTemple && Math.abs(g.temple_mm - orderedTemple) >= 5) {
    flags.push(`Temple: customer wears ${g.temple_mm} mm, order says ${orderedTemple} mm - confirm on the call.`);
  }
  if (g?.front_width_mm && faceWidth && faceWidth - g.front_width_mm >= 8) {
    flags.push(`Reference front (${g.front_width_mm} mm) is ${Math.round(faceWidth - g.front_width_mm)} mm narrower than the measured face - ask where it pinches.`);
  }
  if (g && g.confidence !== "high") flags.push("Brand/model identification is not certain - verify with the search link.");

  const rerun = async (raw?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const { data, error } = await supabase.functions.invoke("bespoke-admin-orders", {
        body: { password, action: "lookup_reference_glasses", id: order.id, ...(raw ? { raw } : {}) },
      });
      const code = (data as { error?: string } | null)?.error;
      if (code) throw new Error(code === "no_reference_glasses" ? "No glasses text to look up." : code);
      if (error) throw error;
      onOrderChange((data as any).patch);
      setDraft(null);
      setMsg({ ok: true, text: "Lookup updated." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Lookup failed." });
    } finally {
      setBusy(false);
    }
  };

  const frontLabel = g?.front_width_mm
    ? `${g.front_width_mm} mm${g.front_width_source === "estimate" ? " (estimate: 2×lens + bridge + 18)" : g.front_width_source === "ai_known" ? " (AI, unverified)" : ""}`
    : null;

  return (
    <>
      <Group
        title="Reference glasses"
        action={
          <button type="button" style={editBtn} disabled={busy} onClick={() => setDraft(order.reference_glasses_raw ?? "")}>
            {busy ? "Checking…" : "Re-check"}
          </button>
        }
      >
        {order.interview_at && (
          <Field label="Call held" value={`${fmtDate(order.interview_at)} · ${order.interview_timezone ?? ""}`} />
        )}
        {order.interview_fitlens_answer && <Field label="FitLens scan (customer says)" value={order.interview_fitlens_answer} />}
        <Field label="Temple text (as typed)" value={order.reference_glasses_raw} />
        <Field label="Brand / model" value={g ? [g.brand, g.model].filter(Boolean).join(" ") || null : "Lookup pending"} />
        <Field label="Colour" value={g ? [g.colour_code, g.colour_name].filter(Boolean).join(" · ") || null : null} />
        <Field label="Shape / material" value={g ? [g.shape, g.material].filter(Boolean).join(" · ") || null : null} />
        <Field label="Lens · bridge · temple" value={g?.lens_mm ? `${g.lens_mm} · ${g.bridge_mm ?? "?"} · ${g.temple_mm ?? "?"} mm` : null} />
        <Field label="Front width" value={frontLabel} />
        <Field label="Identification confidence" value={g?.confidence} />
        <Field label="Ordered frame" value={[order.frame_name, order.front_code, (order.metadata as any)?.temple_length ? `temple ${(order.metadata as any).temple_length}` : null].filter(Boolean).join(" · ")} />
        {g?.notes && <Field label="Lookup notes" value={g.notes} />}
        {g?.search_url && (
          <div style={{ borderTop: `1px solid ${T.hair}`, padding: "8px 0", fontSize: 15 }}>
            <a href={g.search_url} target="_blank" rel="noreferrer" style={{ color: T.ink }}>Verify on Google ↗</a>
          </div>
        )}
      </Group>
      {draft !== null && (
        <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Brand model colour 52 21-145"
            style={{ flex: "1 1 260px", padding: "8px 10px", background: "transparent", color: T.ink, border: `1px solid ${T.hair}` }}
          />
          <button type="button" style={editBtn} disabled={busy || !draft.trim()} onClick={() => rerun(draft.trim())}>Look up</button>
          <button type="button" style={editBtn} disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
        </div>
      )}
      {flags.length > 0 && (
        <ul style={{ margin: "10px 0 0", padding: "10px 12px 10px 28px", border: "1px solid rgba(217,145,32,0.4)", background: "rgba(217,145,32,0.08)", color: "#D99120", fontSize: 15, lineHeight: 1.6 }}>
          {flags.map((f) => <li key={f}>{f}</li>)}
        </ul>
      )}
      {answers.length > 0 && (
        <details style={{ marginTop: 8, fontSize: 15, color: T.dim }}>
          <summary style={{ cursor: "pointer" }}>All Calendly answers ({answers.length})</summary>
          <dl style={{ margin: "8px 0 0" }}>
            {answers.map((a) => (
              <div key={a.question} style={{ padding: "4px 0" }}>
                <dt style={{ color: T.mute }}>{a.question}</dt>
                <dd style={{ margin: 0, color: T.ink }}>{a.answer || "—"}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {msg && <p style={{ color: msg.ok ? T.dim : "#e2725b", fontSize: 14, marginTop: 8 }}>{msg.text}</p>}
    </>
  );
}

function BriefBlock({
  order, password, onOrderChange,
}: {
  order: Record<string, any>;
  password: string;
  onOrderChange: (patch: Record<string, unknown>) => void;
}) {
  const [busy, setBusy] = useState<"upload" | "download" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setMsg(null);
    if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      setMsg({ ok: false, text: BRIEF_ERRORS.pdf_only });
      return;
    }
    if (file.size > BRIEF_MAX) {
      setMsg({ ok: false, text: BRIEF_ERRORS.too_large });
      return;
    }
    setBusy("upload");
    try {
      const up = await briefCall(password, { action: "brief_upload_url", id: order.id, filename: file.name, size: file.size });
      const { error } = await supabase.storage
        .from("bespoke-cad")
        .uploadToSignedUrl(up.path, up.token, file, { contentType: "application/pdf", upsert: true });
      if (error) throw error;
      const done = await briefCall(password, { action: "brief_confirm", id: order.id, filename: file.name });
      onOrderChange({
        brief_path: done.brief_path,
        brief_filename: done.brief_filename,
        brief_uploaded_at: done.brief_uploaded_at,
      });
      setMsg({ ok: true, text: "Production brief saved." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Upload failed." });
    } finally {
      setBusy(null);
    }
  };

  const onDownload = async () => {
    setBusy("download");
    setMsg(null);
    try {
      await downloadBrief(password, order.id);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Download failed." });
    } finally {
      setBusy(null);
    }
  };

  const btn: React.CSSProperties = {
    background: "none", color: T.gold, border: `1px solid rgba(194,160,90,0.45)`, padding: "9px 14px",
    borderRadius: 2, fontSize: 13, letterSpacing: "0.16em", textTransform: "uppercase", cursor: "pointer",
  };

  return (
    <Group title="Production brief">
      <Field label="File" value={order.brief_filename || "No brief uploaded"} />
      <Field label="Uploaded" value={order.brief_uploaded_at ? fmtDate(order.brief_uploaded_at) : "—"} />
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 8, gridColumn: "1 / -1" }}>
        {order.brief_path ? (
          <button type="button" onClick={onDownload} disabled={busy !== null} style={btn}>
            {busy === "download" ? "Preparing…" : "Download"}
          </button>
        ) : null}
        <label style={{ ...btn, opacity: busy ? 0.6 : 1, position: "relative", overflow: "hidden" }}>
          {busy === "upload" ? "Uploading…" : order.brief_path ? "Replace PDF" : "Upload PDF"}
          <input
            ref={inputRef}
            type="file"
            accept="application/pdf"
            aria-label={order.brief_path ? "Replace production brief PDF" : "Upload production brief PDF"}
            onChange={onFile}
            disabled={busy !== null}
            style={{ position: "absolute", inset: 0, opacity: 0, cursor: "pointer", width: "100%" }}
          />
        </label>
        {msg && <span style={{ fontSize: 14, color: msg.ok ? T.gold : "#e2725b" }}>{msg.text}</span>}
      </div>
    </Group>
  );
}

function MeasureInviteBlock({ order, password }: { order: Record<string, any>; password: string }) {
  const [invites, setInvites] = useState<Array<Record<string, any>>>([]);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const call = useCallback(
    async (action: "list" | "create" | "revoke", sendEmail = true) => {
      setBusy(true);
      setMsg(null);
      try {
        const { data, error } = await supabase.functions.invoke("measure-invite-create", {
          body: { password, orderId: order.id, action, sendEmail },
        });
        if (error) throw error;
        const payload = (data ?? {}) as Record<string, any>;
        if (payload.error) throw new Error(payload.error);
        if (payload.url) {
          setLink(payload.url);
          setMsg(sendEmail ? "Invitation sent to the customer." : "Link created.");
        }
        if (action !== "list") await refresh();
        else setInvites(payload.invites ?? []);
      } catch (err) {
        setMsg(err instanceof Error ? err.message : "Failed");
      } finally {
        setBusy(false);
      }
    },
    [order.id, password],
  );

  const refresh = useCallback(async () => {
    const { data } = await supabase.functions.invoke("measure-invite-create", {
      body: { password, orderId: order.id, action: "list" },
    });
    setInvites(((data ?? {}) as Record<string, any>).invites ?? []);
  }, [order.id, password]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const state = (i: Record<string, any>) =>
    i.measurement_scan_id ? "Scan received" : i.revoked_at ? "Cancelled" : i.used_at ? "Opened" : "Sent";

  return (
    <section style={{ marginTop: 22 }}>
      <h3 style={{ fontFamily: SERIF, fontSize: 20, margin: "0 0 6px" }}>Fitting form invitation</h3>
      <p style={{ color: T.dim, fontSize: 14, margin: "0 0 10px", lineHeight: 1.6 }}>
        Emails the customer their link to the fitting form: one photo with a card and the numbers from their current glasses. Use it to ask for the fitting again.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          disabled={busy}
          onClick={() => void call("create", true)}
          style={{ minHeight: 40, padding: "0 16px", background: "#C2A05A", color: "#0B0A09", border: 0, borderRadius: 2, fontFamily: SANS, fontSize: 15, fontWeight: 700, cursor: "pointer" }}
        >
          Send invitation
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void call("create", false)}
          style={{ minHeight: 40, padding: "0 16px", background: "transparent", color: T.ink, border: `1px solid ${T.hair}`, borderRadius: 2, fontFamily: SANS, fontSize: 15, cursor: "pointer" }}
        >
          Create link only
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void call("revoke")}
          style={{ minHeight: 40, padding: "0 16px", background: "transparent", color: T.dim, border: `1px solid ${T.hair}`, borderRadius: 2, fontFamily: SANS, fontSize: 15, cursor: "pointer" }}
        >
          Cancel old scan links
        </button>
      </div>
      {msg && <p style={{ color: T.dim, fontSize: 14, marginTop: 10 }}>{msg}</p>}
      {link && (
        <p style={{ marginTop: 8, fontSize: 14, wordBreak: "break-all", color: T.ink }}>
          {link}
          <br />
          <span style={{ color: T.mute }}>Copy it if you want to send it yourself.</span>
        </p>
      )}
      {invites.length > 0 && (
        <ul style={{ margin: "12px 0 0", padding: 0, listStyle: "none", color: T.dim, fontSize: 14, lineHeight: 1.8 }}>
          {invites.map((i) => (
            <li key={i.id}>
              {state(i)} · {fmtDate(i.created_at)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const DISPATCH_FIELDS = [
  { key: "courier", label: "Courier", placeholder: "DHL Express" },
  { key: "tracking_number", label: "Tracking number", placeholder: "1234567890" },
  { key: "parcel_weight_kg", label: "Weight (kg)", placeholder: "0.6" },
  { key: "shipped_at", label: "Ship date", placeholder: "2026-09-16", type: "date" },
  { key: "dispatch_note", label: "Note", placeholder: "Left with reception" },
] as const;

// Writes only the five dispatch columns, debounced, through the admin-guarded
// edge function. Measurements, address and consent are never touched here.
function DispatchBlock({ order, password }: { order: Record<string, any>; password: string }) {
  const [form, setForm] = useState(() => ({
    courier: order.courier ?? "",
    tracking_number: order.tracking_number ?? "",
    parcel_weight_kg: order.parcel_weight_kg == null ? "" : String(order.parcel_weight_kg),
    shipped_at: order.shipped_at ? String(order.shipped_at).slice(0, 10) : "",
    dispatch_note: order.dispatch_note ?? "",
  }));
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);

  useEffect(() => {
    if (!dirty.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      setSaving(true);
      setSaveError(null);
      try {
        const { data, error } = await supabase.functions.invoke("bespoke-dispatch-update", {
          body: { password, id: order.id, ...form },
        });
        if (error) throw error;
        if ((data as { error?: string })?.error) throw new Error((data as { error?: string }).error);
        setSavedAt(new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "Save failed");
      } finally {
        setSaving(false);
      }
    }, 800);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [form, order.id, password]);

  const set = (key: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    dirty.current = true;
    setForm((f) => ({ ...f, [key]: e.target.value }));
  };

  return (
    <section style={{ marginTop: 22 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
        <h3 style={{ fontFamily: SERIF, fontSize: 20, margin: "0 0 6px" }}>Dispatch</h3>
        <span style={{ fontSize: 13, color: saveError ? "#e2725b" : T.mute }}>
          {saveError ? saveError : saving ? "Saving…" : savedAt ? `Saved ${savedAt}` : ""}
        </span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
        {DISPATCH_FIELDS.map((f) => (
          <label key={f.key} style={{ display: "block" }}>
            <span style={{ display: "block", fontSize: 12, letterSpacing: "0.16em", textTransform: "uppercase", color: T.mute, marginBottom: 5 }}>
              {f.label}
            </span>
            <input
              type={"type" in f ? f.type : "text"}
              value={(form as Record<string, string>)[f.key]}
              onChange={set(f.key)}
              placeholder={f.placeholder}
              style={{ width: "100%", minHeight: 44, padding: "10px 12px", background: T.bg, border: `1px solid ${T.hair}`, color: T.ink, borderRadius: 2, fontFamily: SANS, fontSize: 15 }}
            />
          </label>
        ))}
      </div>
    </section>
  );
}
