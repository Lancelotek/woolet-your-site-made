// Admin-only bespoke production console. Password-gated (ADMIN_CRM_PASSWORD).
// Returns bespoke orders with their photo/consent record, scan profile and
// short-lived signed links to the private photo files.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { PREVIEW_BUCKET, generateOrderPreview } from "../_shared/bespoke-preview.ts";
import { identifyReferenceGlasses } from "../_shared/reference-glasses.ts";
import {
  WORKSHOP_BUCKET,
  classifyWorkshopFile,
  newWorkshopToken,
  workshopBrief,
  workshopUploadUrl,
} from "../_shared/bespoke-workshop.ts";
import { sendTemplateEmailAndLog } from "../_shared/transactional-email-templates/send-and-log.ts";
import { MAREK_SENDER } from "../_shared/transactional-email-templates/send-email.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-password",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN_PASSWORD = Deno.env.get("ADMIN_CRM_PASSWORD") ?? "";
const BESPOKE_PASSWORD = Deno.env.get("BESPOKE_ADMIN_PASSWORD") ?? "";

const SIGNED_TTL = 60 * 15;
const SITE_ORIGIN = "https://woolet.co";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- Admin in-place edit: whitelist per modal section ----
const SECTIONS: Record<string, string[]> = {
  customer: ["customer_name", "customer_email", "source"],
  specification: [
    "frame_name", "front_code", "temple_code", "finish_id", "lens_type", "lens_tint_code", "engraving_text",
    "reading_strength_mode", "reading_strength", "reading_strength_left", "reading_strength_right",
  ],
  form: ["ai_face_width_mm", "ai_temple_to_temple_mm", "ai_bridge_width_mm", "ai_inner_canthal_mm", "ai_pd_mm", "ai_notes"],
  manual: [
    "manual_face_width_mm", "manual_temple_to_temple_mm", "manual_bridge_width_mm", "manual_pd_mm",
    "manual_temple_length_mm", "manual_head_circumference_mm", "manual_ear_to_ear_mm", "manual_notes",
  ],
  shipping: [
    "shipping_name", "shipping_phone", "shipping_line1", "shipping_line2", "shipping_city",
    "shipping_state", "shipping_postal_code", "shipping_country",
  ],
};
// Mirrors MEASUREMENT_RANGES in src/data/bespoke-options.ts (+ fields it doesn't cover).
const RANGES: Record<string, [number, number]> = {
  face_width_mm: [125, 175],
  temple_to_temple_mm: [120, 160],
  bridge_width_mm: [14, 26],
  pd_mm: [50, 80],
  temple_length_mm: [120, 160],
  inner_canthal_mm: [20, 45],
  head_circumference_mm: [480, 680],
  ear_to_ear_mm: [250, 450],
};
const SOURCES = [
  "ChatGPT", "Other AI assistant (Perplexity, Gemini, Claude)", "Google", "Instagram", "TikTok", "Facebook", "Friend", "Other",
];
const COUNTRIES = new Set(
  "AE AR AT AU BE BG BR CA CH CL CN CO CY CZ DE DK EE EG ES FI FR GB GR HK HR HU ID IE IL IN IS IT JP KR LT LU LV MA MT MX MY NL NO NZ PE PH PL PT RO RS SA SE SG SI SK TH TR TW UA US VN ZA".split(" "),
);
const READING_MODES = ["same", "different", "confirm_later"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validateField(k: string, raw: unknown): { ok: boolean; value?: unknown } {
  const s = raw == null ? "" : String(raw).trim();
  const range = Object.entries(RANGES).find(([suf]) => /^(ai|manual)_/.test(k) && k.endsWith(suf));
  if (range) {
    if (s === "") return { ok: true, value: null };
    const n = Number(s.replace(",", "."));
    if (!Number.isFinite(n) || n < range[1][0] || n > range[1][1]) return { ok: false };
    return { ok: true, value: Math.round(n * 10) / 10 };
  }
  if (k === "customer_email") {
    const e = s.toLowerCase();
    return e.length <= 254 && EMAIL_RE.test(e) ? { ok: true, value: e } : { ok: false };
  }
  if (k === "source") return s === "" ? { ok: true, value: null } : SOURCES.includes(s) ? { ok: true, value: s } : { ok: false };
  if (k === "shipping_country") {
    const c = s.toUpperCase();
    return c === "" ? { ok: true, value: null } : COUNTRIES.has(c) ? { ok: true, value: c } : { ok: false };
  }
  if (k === "reading_strength_mode") return s === "" ? { ok: true, value: null } : READING_MODES.includes(s) ? { ok: true, value: s } : { ok: false };
  if (k === "shipping_phone" && s !== "" && !/^\+?[\d\s().-]{6,30}$/.test(s)) return { ok: false };
  const cap = /notes$/.test(k) ? 2000 : /line|name/.test(k) ? 200 : 120;
  if (s.length > cap) return { ok: false };
  return { ok: true, value: s === "" ? null : s };
}

function maskEmail(e: string): string {
  const [u, d] = e.split("@");
  if (!d) return e ? "***" : "";
  return `${u.slice(0, 1)}***@${d}`;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const body = (await req.json().catch(() => ({}))) as {
      password?: string;
      // Every action this endpoint actually branches on; the old narrower
      // union made the later comparisons read as unreachable.
      action?:
        | "list"
        | "detail"
        | "render_preview"
        | "lookup_reference_glasses"
        | "brief_upload_url"
        | "brief_confirm"
        | "brief_download"
        | "workshop_link"
        | "workshop_files"
        | "workshop_file_update"
        | "workshop_brief"
        | "edit"
        | "archive"
        | "delete";
      id?: string;
    };
    const provided = body.password ?? req.headers.get("x-admin-password") ?? "";
    const ok =
      (!!ADMIN_PASSWORD && provided === ADMIN_PASSWORD) ||
      (!!BESPOKE_PASSWORD && provided === BESPOKE_PASSWORD);
    if (!ok) {
      return json({ error: "Invalid password" }, 401);
    }

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

    if (body.action === "detail") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);

      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);

      const { data: photo } = await admin
        .from("bespoke_order_photos")
        .select("*")
        .or(
          order.session_ref
            ? `order_id.eq.${order.id},session_ref.eq.${order.session_ref}`
            : `order_id.eq.${order.id}`,
        )
        .order("uploaded_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      // Every scan of this order, newest first — a second scan never replaces
      // the first, so the two can be compared before anything is cut.
      const { data: scanRows } = await admin
        .from("bespoke_scan_profiles")
        .select("*")
        .or(
          order.session_ref
            ? `order_id.eq.${order.id},session_ref.eq.${order.session_ref}`
            : `order_id.eq.${order.id}`,
        )
        .order("created_at", { ascending: false })
        .limit(20);
      const scans = scanRows ?? [];
      const scan = scans[0] ?? null;

      const sign = async (path?: string | null) => {
        if (!path || photo?.consent_withdrawn_at) return null;
        const { data } = await admin.storage.from("bespoke-photos").createSignedUrl(path, SIGNED_TTL);
        return data?.signedUrl ?? null;
      };
      const signPreview = async (path?: string | null) => {
        if (!path) return null;
        const { data } = await admin.storage
          .from(PREVIEW_BUCKET)
          .createSignedUrl(path, SIGNED_TTL);
        return data?.signedUrl ?? null;
      };

      // Pipeline history for the CRM panel — newest first.
      const { data: crmEvents } = await admin
        .from("bespoke_crm_events")
        .select("id, from_stage, to_stage, note, created_by, created_at")
        .eq("order_id", order.id)
        .order("created_at", { ascending: false })
        .limit(100);

      return json({
        order,
        photo: photo ?? null,
        scan: scan ?? null,
        scans,
        crm_events: crmEvents ?? [],
        files: {
          photo_url: await sign(photo?.photo_path),
          vto_url: await sign(photo?.vto_path),
          geometry_url: await sign(photo?.geometry_path),
          profile_url: await sign((photo as any)?.profile_path),
          preview_url: await signPreview((order as any).ai_preview_path),
        },
      });
    }

    // ---- Production brief PDF (bespoke-cad/briefs/{order_id}/{filename}) ----
    const act = (body as any).action as string | undefined;
    if (act === "brief_upload_url" || act === "brief_confirm" || act === "brief_download") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, brief_path, brief_filename")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);
      const bucket = admin.storage.from(PREVIEW_BUCKET);

      if (act === "brief_download") {
        if (!order.brief_path) return json({ error: "no_brief" }, 404);
        const { data } = await bucket.createSignedUrl(order.brief_path, 120, {
          download: order.brief_filename || "production-brief.pdf",
        });
        return json({ url: data?.signedUrl ?? null });
      }

      const raw = String((body as any).filename ?? "").trim();
      const safe = raw.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, " ").slice(0, 120);
      if (!safe || !/\.pdf$/i.test(safe)) return json({ error: "pdf_only" }, 400);
      const path = `briefs/${id}/${safe}`;

      if (act === "brief_upload_url") {
        const size = Number((body as any).size ?? 0);
        if (size > 15 * 1024 * 1024) return json({ error: "too_large" }, 400);
        const { data, error: upErr } = await bucket.createSignedUploadUrl(path, { upsert: true });
        if (upErr) throw upErr;
        return json({ path, token: data.token });
      }

      // brief_confirm: validate the uploaded object, clean old files, save columns.
      const { data: listed } = await bucket.list(`briefs/${id}`, { limit: 100 });
      const obj = (listed ?? []).find((f) => f.name === safe);
      if (!obj) return json({ error: "upload_missing" }, 400);
      const meta = (obj.metadata ?? {}) as { size?: number; mimetype?: string };
      if ((meta.size ?? 0) > 15 * 1024 * 1024 || (meta.mimetype && meta.mimetype !== "application/pdf")) {
        await bucket.remove([path]);
        return json({ error: meta.mimetype !== "application/pdf" ? "pdf_only" : "too_large" }, 400);
      }
      const stale = (listed ?? []).filter((f) => f.name !== safe).map((f) => `briefs/${id}/${f.name}`);
      if (stale.length) await bucket.remove(stale);
      const now = new Date().toISOString();
      const { error: updErr } = await admin
        .from("bespoke_orders")
        .update({ brief_path: path, brief_filename: safe, brief_uploaded_at: now })
        .eq("id", id);
      if (updErr) throw updErr;
      await admin.from("bespoke_crm_events").insert({
        order_id: id,
        from_stage: null,
        to_stage: null,
        note: `Production brief uploaded: ${safe}`,
        created_by: "admin",
      });
      return json({ ok: true, brief_path: path, brief_filename: safe, brief_uploaded_at: now });
    }

    if (act === "edit") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const section = String((body as any).section ?? "");
      const fields = SECTIONS[section];
      if (!fields) return json({ error: "invalid_section" }, 400);
      const input = ((body as any).values ?? {}) as Record<string, unknown>;
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select(fields.join(", ") + ", id")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);

      const patch: Record<string, unknown> = {};
      const errors: string[] = [];
      for (const k of fields) {
        if (!(k in input)) continue;
        const res = validateField(k, input[k]);
        if (!res.ok) { errors.push(k); continue; }
        const prev = (order as any)[k] ?? null;
        if (String(prev ?? "") !== String(res.value ?? "")) patch[k] = res.value;
      }
      if (errors.length) return json({ error: "invalid_fields", fields: errors }, 400);
      const changed = Object.keys(patch);
      if (!changed.length) return json({ ok: true, patch: {} });
      if (section === "shipping") patch.shipping_admin_edited_at = new Date().toISOString();

      const { error: updErr } = await admin.from("bespoke_orders").update(patch).eq("id", id);
      if (updErr) throw updErr;
      const show = (k: string, v: unknown) => {
        const s = v == null ? "" : String(v);
        return k === "customer_email" ? maskEmail(s) : s.slice(0, 80);
      };
      const note =
        "Edited by admin: " +
        changed.map((k) => `${k} '${show(k, (order as any)[k])}' -> '${show(k, patch[k])}'`).join(", ");
      await admin.from("bespoke_crm_events").insert({
        order_id: id, from_stage: null, to_stage: null, note: note.slice(0, 2000), created_by: "admin",
      });
      return json({ ok: true, patch });
    }

    // ---- Reference glasses from the fitting interview: re-run the lookup,
    // optionally with temple text corrected by the admin.
    if ((body as any).action === "lookup_reference_glasses") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, reference_glasses_raw")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);
      const override = typeof (body as any).raw === "string" ? (body as any).raw.trim().slice(0, 300) : "";
      const raw = override || order.reference_glasses_raw || "";
      if (!raw) return json({ error: "no_reference_glasses" }, 400);
      const result = await identifyReferenceGlasses(raw);
      const patch = {
        reference_glasses_raw: raw,
        reference_glasses: result,
        reference_glasses_checked_at: result.checked_at,
      };
      const { error: upErr } = await admin.from("bespoke_orders").update(patch).eq("id", id);
      if (upErr) throw upErr;
      return json({ ok: true, patch });
    }

    if (body.action === "render_preview") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, frame_name, front_code, temple_code, finish_id")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);

      const path = await generateOrderPreview(admin as any, order as any);
      if (!path) return json({ error: "render_failed" }, 502);
      const { data: signed } = await admin.storage
        .from(PREVIEW_BUCKET)
        .createSignedUrl(path, SIGNED_TTL);
      return json({ preview_url: signed?.signedUrl ?? null });
    }

    // ---- Workshop upload link + files (bespoke-workshop/orders/{order_id}/...) ----
    // The link lets Warren upload the 3D model video, CAD files and photos to
    // this order without logging in. "rotate" replaces the token: the old link
    // stops working at once.
    if (act === "workshop_link" || act === "workshop_files" || act === "workshop_file_update" || act === "workshop_brief") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, case_no, crm_stage, workshop_token, workshop_token_created_at, frame_name, front_code, temple_code, finish_id, lens_type, lens_tint_code, engraving_text, reading_strength_mode, reading_strength, reading_strength_left, reading_strength_right, brief_path, brief_filename")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);
      const o = order as Record<string, any>;

      const filesSnapshot = async () => {
        const { data: rows } = await admin
          .from("bespoke_workshop_files")
          .select("id, storage_path, file_name, content_type, size_bytes, kind, note, uploaded_by, show_to_customer, created_at")
          .eq("order_id", id)
          .is("removed_at", null)
          .order("created_at", { ascending: false })
          .limit(200);
        const files = [];
        for (const r of (rows ?? []) as Array<Record<string, any>>) {
          const bucket = admin.storage.from(WORKSHOP_BUCKET);
          const { data: view } = await bucket.createSignedUrl(r.storage_path, 60 * 60);
          const { data: dl } = await bucket.createSignedUrl(r.storage_path, 60 * 60, { download: r.file_name });
          const { storage_path: _p, ...rest } = r;
          files.push({ ...rest, view_url: view?.signedUrl ?? null, download_url: dl?.signedUrl ?? null });
        }
        return {
          link: o.workshop_token ? workshopUploadUrl(SITE_ORIGIN, o.workshop_token) : null,
          link_created_at: o.workshop_token_created_at ?? null,
          files,
        };
      };

      if (act === "workshop_link" || act === "workshop_brief") {
        const rotate = act === "workshop_link" && (body as any).rotate === true;
        if (!o.workshop_token || rotate) {
          const now = new Date().toISOString();
          const token = newWorkshopToken();
          const { error: upErr } = await admin
            .from("bespoke_orders")
            .update({ workshop_token: token, workshop_token_created_at: now })
            .eq("id", id);
          if (upErr) throw upErr;
          await admin.from("bespoke_crm_events").insert({
            order_id: id,
            from_stage: o.crm_stage ?? null,
            to_stage: o.crm_stage ?? null,
            note: o.workshop_token ? "Workshop upload link replaced - the old link no longer works" : "Workshop upload link created",
            created_by: "admin",
          });
          o.workshop_token = token;
          o.workshop_token_created_at = now;
        }
      }

      // The email to the workshop: specification + brief PDF + upload link.
      // send=false returns the preview (and the plain text to copy into Gmail).
      if (act === "workshop_brief") {
        let briefUrl: string | null = null;
        if (o.brief_path) {
          const { data: signed } = await admin.storage
            .from(PREVIEW_BUCKET)
            .createSignedUrl(o.brief_path, 7 * 24 * 60 * 60, { download: o.brief_filename || "production-brief.pdf" });
          briefUrl = signed?.signedUrl ?? null;
        }
        const message = String((body as any).message ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, "").slice(0, 3000);
        const brief = workshopBrief(o as any, workshopUploadUrl(SITE_ORIGIN, o.workshop_token), { briefUrl, message });
        if ((body as any).send !== true) return json({ ...(await filesSnapshot()), brief });

        const to = String((body as any).to ?? "").trim().toLowerCase();
        if (to.length > 254 || !EMAIL_RE.test(to)) return json({ error: "invalid_email" }, 400);
        const result = await sendTemplateEmailAndLog("bespoke-workshop-brief", to, {
          ...MAREK_SENDER,
          idempotencyKey: `bespoke-workshop-brief-${id}-${Date.now()}`,
          templateData: {
            subject: brief.subject,
            preview: brief.preview,
            heading: brief.heading,
            paragraphs: brief.paragraphs,
            rows: brief.rows,
            formatRule: brief.formatRule,
            ctaLabel: brief.ctaLabel,
            ctaUrl: brief.ctaUrl,
          },
        });
        if (!result.sent) return json({ error: "recipient_suppressed" }, 409);
        await admin.from("bespoke_crm_events").insert({
          order_id: id,
          from_stage: o.crm_stage ?? null,
          to_stage: o.crm_stage ?? null,
          note: `Specification + upload link emailed to the workshop (${to})`,
          created_by: "admin",
        });
        return json({ ...(await filesSnapshot()), brief, sent_to: to });
      }

      if (act === "workshop_file_update") {
        const fileId = String((body as any).file_id ?? "");
        if (!UUID_RE.test(fileId)) return json({ error: "invalid_id" }, 400);
        const { data: f } = await admin
          .from("bespoke_workshop_files")
          .select("id, storage_path, file_name, kind")
          .eq("id", fileId)
          .eq("order_id", id)
          .is("removed_at", null)
          .maybeSingle();
        if (!f) return json({ error: "not_found" }, 404);
        if ((body as any).remove === true) {
          await admin.storage.from(WORKSHOP_BUCKET).remove([f.storage_path]);
          await admin.from("bespoke_workshop_files").update({ removed_at: new Date().toISOString() }).eq("id", fileId);
          await admin.from("bespoke_crm_events").insert({
            order_id: id,
            from_stage: o.crm_stage ?? null,
            to_stage: o.crm_stage ?? null,
            note: `Workshop file removed: ${f.file_name}`,
            created_by: "admin",
          });
        } else if (typeof (body as any).show_to_customer === "boolean") {
          // CAD and ZIP files are not viewable in a browser: never on the customer page.
          const kind = classifyWorkshopFile(f.file_name) ?? f.kind;
          const show = (body as any).show_to_customer && kind !== "cad" && kind !== "archive";
          await admin.from("bespoke_workshop_files").update({ show_to_customer: show }).eq("id", fileId);
        }
      }

      return json(await filesSnapshot());
    }

    // ---- Archive / restore. Hides an order from the working lists without
    // deleting anything. The flag is merged into metadata so no other key is
    // lost and no schema change is needed.
    if (act === "archive") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const archive = (body as any).archived !== false;
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, metadata")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);
      const meta = { ...((order.metadata ?? {}) as Record<string, unknown>) };
      if (archive) {
        meta.archived_at = new Date().toISOString();
        const reason = String((body as any).reason ?? "").trim().slice(0, 200);
        if (reason) meta.archived_reason = reason;
        else delete meta.archived_reason;
      } else {
        delete meta.archived_at;
        delete meta.archived_reason;
      }
      const { error: upErr } = await admin.from("bespoke_orders").update({ metadata: meta }).eq("id", id);
      if (upErr) throw upErr;
      return json({ ok: true, patch: { metadata: meta } });
    }

    // ---- Delete an order (test rows, duplicates). Removes dependent rows
    // first, then the order itself; storage cleanup is best-effort.
    if (act === "delete") {
      const id = body.id ?? "";
      if (!UUID_RE.test(id)) return json({ error: "invalid_id" }, 400);
      const { data: order, error } = await admin
        .from("bespoke_orders")
        .select("id, case_no, brief_path, dossier_path, ai_preview_path")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return json({ error: "not_found" }, 404);

      const { data: photoRows } = await admin
        .from("bespoke_order_photos")
        .select("photo_path, geometry_path, vto_path, profile_path")
        .eq("order_id", id);
      const { data: workshopRows } = await admin
        .from("bespoke_workshop_files")
        .select("storage_path")
        .eq("order_id", id);

      for (const table of [
        "bespoke_crm_events",
        "bespoke_measure_invites",
        "bespoke_order_photos",
        "bespoke_report_verifications",
        "bespoke_scan_contexts",
        "bespoke_scan_profiles",
        "bespoke_stage_history",
      ]) {
        const { error: delErr } = await admin.from(table).delete().eq("order_id", id);
        if (delErr) throw delErr;
      }
      const { error: orderDelErr } = await admin.from("bespoke_orders").delete().eq("id", id);
      if (orderDelErr) throw orderDelErr;

      // Best-effort storage cleanup — failures here must not fail the delete.
      try {
        const photoPaths = (photoRows ?? [])
          .flatMap((r) => [r.photo_path, r.geometry_path, r.vto_path, r.profile_path])
          .filter((p): p is string => Boolean(p));
        if (photoPaths.length) await admin.storage.from("bespoke-photos").remove(photoPaths);
        if (order.brief_path) await admin.storage.from("bespoke-cad").remove([order.brief_path]);
        if (order.dossier_path) await admin.storage.from("bespoke-cad").remove([order.dossier_path]);
        if (order.ai_preview_path) await admin.storage.from(PREVIEW_BUCKET).remove([order.ai_preview_path]);
        const workshopPaths = (workshopRows ?? []).map((r) => r.storage_path as string).filter(Boolean);
        if (workshopPaths.length) await admin.storage.from(WORKSHOP_BUCKET).remove(workshopPaths);
      } catch (e) {
        console.warn("[bespoke-admin-orders] storage cleanup after delete", e);
      }

      return json({ ok: true, deleted: id, case_no: order.case_no ?? null });
    }

    const { data: orders, error: listError } = await admin
      .from("bespoke_orders")
      .select(
        "id, case_no, created_at, customer_email, customer_name, source, frame_name, front_code, temple_code, finish_id, lens_type, lens_tint_code, reading_strength_mode, reading_strength, reading_strength_left, reading_strength_right, engraving_text, amount_cents, currency, environment, measurements_submitted_at, session_ref, production_blocked, stripe_session_id, metadata, delivered_at, shipping_submitted_at, shipping_name, shipping_phone, shipping_line1, shipping_line2, shipping_city, shipping_state, shipping_postal_code, shipping_country, courier, tracking_number, parcel_weight_kg, shipped_at, dispatch_note, crm_stage, crm_stage_1_at, crm_stage_2_at, crm_stage_3_at, crm_stage_4_at, crm_stage_5_at, crm_stage_6_at, crm_notes, brief_path, brief_filename, brief_uploaded_at, ai_bridge_width_mm, ai_inner_canthal_mm, manual_bridge_width_mm, manual_face_width_mm, manual_temple_to_temple_mm, manual_pd_mm, manual_temple_length_mm, manual_head_circumference_mm, manual_ear_to_ear_mm",
      )
      .order("created_at", { ascending: false })
      .limit(200);
    if (listError) throw listError;

    const { data: photos } = await admin
      .from("bespoke_order_photos")
      .select("order_id, session_ref, photo_path, vto_path, consent_at, consent_withdrawn_at");

    const rows = (orders ?? []).map((o) => {
      const p = (photos ?? []).find(
        (x) => x.order_id === o.id || (o.session_ref && x.session_ref === o.session_ref),
      );
      return {
        ...o,
        has_photo: Boolean(p?.photo_path),
        has_tryon: Boolean(p?.vto_path),
        consent_at: p?.consent_at ?? null,
        consent_withdrawn_at: p?.consent_withdrawn_at ?? null,
      };
    });

    return json({
      rows,
      summary: {
        total: rows.length,
        with_measurements: rows.filter((r) => r.measurements_submitted_at).length,
        with_photo: rows.filter((r) => r.has_photo).length,
        blocked: rows.filter((r) => r.production_blocked).length,
      },
    });
  } catch (err) {
    console.error("[bespoke-admin-orders]", err);
    return json({ error: "server_error" }, 500);
  }
});
