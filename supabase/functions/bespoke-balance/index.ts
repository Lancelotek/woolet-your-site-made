// Buyer-facing side of the Bespoke deposit plan. Keyed by the Stripe session id
// of the deposit (the same `sid` the measurements page uses).
//
// POST { action: "status",   sid }
// POST { action: "checkout", sid, returnUrl }   -> Stripe session for the balance
// POST { action: "revision", sid, note }        -> ask for a correction of the 3D model
// POST { action: "approve_model", sid }         -> flow 2 only: approve the 3D model (already paid)
//
// The amount is always read from the order - never from the browser.

import { createClient } from "npm:@supabase/supabase-js@2";
import { type StripeEnv, createStripeClient } from "../_shared/stripe.ts";
import { balanceState, daysLeft, formatDueDate, formatUsdCents } from "../_shared/bespoke-balance.ts";
import { MAX_MODEL_CORRECTIONS, PREVIEW_WINDOW_DAYS, correctionLabel, isPreviewFirst, modelStatus } from "../_shared/bespoke-flow.ts";
import { WORKSHOP_BUCKET, customerVisibleFiles } from "../_shared/bespoke-workshop.ts";
import { sendTemplateEmailAndLog } from "../_shared/transactional-email-templates/send-and-log.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const SID_RE = /^[A-Za-z0-9_-]{20,200}$/;
const RETURN_URL_RE = /^https:\/\/(woolet\.co|[a-z0-9-]+\.lovable\.app|[a-z0-9-]+\.lovableproject\.com)\/|^http:\/\/localhost(:\d+)?\//;
const MAX_REVISIONS = 5;

// Attribution captured at the deposit checkout, carried onto the balance
// payment so both conversions join the same visitor in GA4 and Meta.
const ATTRIBUTION_KEYS = [
  "ga_client_id", "ga_session_id", "ga_cid_src", "wlt_visitor_id",
  "meta_fbp", "meta_fbc", "meta_client_ip_address", "meta_client_user_agent", "meta_event_source_url",
  "utm_source", "utm_medium", "utm_campaign", "lt_utm_source", "lt_utm_medium", "lt_utm_campaign",
  "lt_gclid", "lt_gbraid", "lt_wbraid", "first_touch", "last_touch",
];

const ORDER_COLUMNS =
  "id, case_no, stripe_session_id, customer_email, customer_name, environment, frame_id, frame_name, front_code, temple_code, finish_id, lens_type, engraving_text, ai_preview_url, metadata, payment_plan, total_cents, deposit_cents, balance_cents, model_sent_at, balance_due_at, balance_paid_at, balance_expired_at, flow_version, preview_sent_at, model_approved_at, shipping_phone";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const sid = String(body.sid ?? "");
    if (!SID_RE.test(sid)) return json({ error: "invalid_sid" }, 400);

    const { data, error } = await supabase.from("bespoke_orders").select(ORDER_COLUMNS).eq("stripe_session_id", sid).maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "not_found" }, 404);
    const order = data as Record<string, any>;

    const { data: revisionRows } = await supabase
      .from("bespoke_model_revisions")
      .select("id, note, created_at, resolved_at")
      .eq("order_id", order.id)
      .order("created_at", { ascending: false })
      .limit(20);
    const revisions = (revisionRows ?? []) as Array<{ id: string; note: string; created_at: string; resolved_at: string | null }>;
    const openRevisions = revisions.filter((r) => !r.resolved_at).length;
    const state = balanceState(order, openRevisions);
    const ref = order.case_no || `WLT-${String(order.id).slice(0, 8).toUpperCase()}`;
    const action = String(body.action ?? "status");
    // Flow 2 (visualization first): the balance is paid on the visualization,
    // the 3D model comes after it and is approved without a payment.
    const v2 = isPreviewFirst(order);
    const model = modelStatus(order, revisions);

    if (action === "status") {
      // The 3D model video, drawing and photos from the workshop, once "Model
      // sent" has published them (see _shared/bespoke-workshop.ts).
      let files: Array<{ name: string; kind: string; contentType: string | null; url: string }> = [];
      if (order.model_sent_at) {
        const { data: fileRows } = await supabase
          .from("bespoke_workshop_files")
          .select("id, storage_path, file_name, kind, content_type, show_to_customer, created_at, removed_at")
          .eq("order_id", order.id)
          .eq("show_to_customer", true)
          .is("removed_at", null)
          .order("created_at", { ascending: true })
          .limit(30);
        const visible = customerVisibleFiles((fileRows ?? []) as Array<Record<string, any> & { id: string; kind: string; show_to_customer: boolean; created_at: string }>, order.model_sent_at);
        for (const f of visible) {
          const { data: signed } = await supabase.storage.from(WORKSHOP_BUCKET).createSignedUrl(f.storage_path, 6 * 60 * 60);
          if (signed?.signedUrl) files.push({ name: f.file_name, kind: f.kind, contentType: f.content_type ?? null, url: signed.signedUrl });
        }
      }
      return json({
        files,
        state,
        orderRef: ref,
        firstName: order.customer_name ? String(order.customer_name).split(" ")[0] : null,
        frameName: order.frame_name ?? "Woolet Bespoke",
        frontCode: order.front_code ?? null,
        templeCode: order.temple_code ?? null,
        finish: order.finish_id ?? null,
        lens: order.lens_type ?? null,
        engraving: order.engraving_text ?? null,
        previewUrl: /^https:\/\//.test(String(order.ai_preview_url ?? "")) ? order.ai_preview_url : null,
        totalCents: order.total_cents ?? null,
        depositCents: order.deposit_cents ?? null,
        balanceCents: order.balance_cents ?? null,
        modelSentAt: order.model_sent_at ?? null,
        balanceDueAt: order.balance_due_at ?? null,
        dueDateLabel: order.balance_due_at ? formatDueDate(order.balance_due_at) : null,
        daysLeft: daysLeft(order.balance_due_at),
        balancePaidAt: order.balance_paid_at ?? null,
        // The buyer's own requests, newest first.
        revisions: revisions.map((r) => ({ note: r.note, createdAt: r.created_at, answered: Boolean(r.resolved_at) })),
        canRequestRevision: (state === "awaiting_payment" || state === "revision_requested") && revisions.length < MAX_REVISIONS,
        // No approval while a correction is open: the buyer would be approving
        // a model they asked us to change.
        canPay: state === "awaiting_payment",
        flow: v2 ? 2 : 1,
        ...(v2
          ? {
              previewSentAt: order.preview_sent_at ?? null,
              windowDays: PREVIEW_WINDOW_DAYS,
              canRequestRevision: model.canRequestCorrection,
              model: {
                state: model.state,
                correctionsUsed: model.correctionsUsed,
                correctionsLeft: model.correctionsLeft,
                maxCorrections: MAX_MODEL_CORRECTIONS,
                canApprove: model.state === "awaiting_approval",
                canRequestCorrection: model.canRequestCorrection,
                approvedAt: order.model_approved_at ?? null,
              },
            }
          : {}),
      });
    }

    if (action === "approve_model") {
      if (!v2) return json({ error: "not_available" }, 400);
      if (model.state === "approved") return json({ ok: true, state: "approved" });
      if (model.state !== "awaiting_approval") return json({ error: "not_open", state: model.state }, 409);
      const approvedAt = new Date().toISOString();
      const { data: done, error: apErr } = await supabase
        .from("bespoke_orders")
        .update({ model_approved_at: approvedAt })
        .eq("id", order.id)
        .is("model_approved_at", null)
        .select("id, crm_stage");
      if (apErr) throw apErr;
      if (done && done.length > 0) {
        const stageNow = Number((done[0] as { crm_stage?: number }).crm_stage ?? 4);
        await supabase.from("bespoke_crm_events").insert({
          order_id: order.id, from_stage: stageNow, to_stage: stageNow,
          note: "3D model approved by the customer", created_by: "system",
        });
        try {
          await sendTemplateEmailAndLog("bespoke-support-alert", undefined, {
            idempotencyKey: `bespoke-model-approved-${order.id}`,
            templateData: {
              heading: `3D model approved - ${ref}`,
              lines: [
                `${order.customer_name ?? ""} <${order.customer_email}>`,
                "The balance is already paid. The frame can go into production - the 2-week build starts now.",
                "https://woolet.co/en/admin/bespoke",
              ],
            },
          });
        } catch (e) {
          console.error("[bespoke-balance] approval alert failed", e);
        }
      }
      return json({ ok: true, state: "approved" });
    }

    if (action === "revision" && v2) {
      if (!model.canRequestCorrection) {
        return json({ error: model.correctionsLeft === 0 ? "too_many_revisions" : "not_open", state: model.state }, 409);
      }
      const note = String(body.note ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, "").trim().slice(0, 2000);
      if (note.length < 3) return json({ error: "note_required" }, 400);
      const { error: insErr } = await supabase.from("bespoke_model_revisions").insert({ order_id: order.id, note });
      if (insErr) throw insErr;
      const n = model.correctionsUsed + 1;
      try {
        await sendTemplateEmailAndLog("bespoke-support-alert", undefined, {
          idempotencyKey: `bespoke-revision-${order.id}-${n}`,
          templateData: {
            heading: `${correctionLabel(n)} requested - ${ref}`,
            lines: [
              `${order.customer_name ?? ""} <${order.customer_email}>`,
              `Request: ${note}`,
              n >= MAX_MODEL_CORRECTIONS
                ? "This is the last included correction. The frame is built to the model you send next."
                : `${MAX_MODEL_CORRECTIONS - n} correction${MAX_MODEL_CORRECTIONS - n === 1 ? "" : "s"} left after this one.`,
              "Press \"Model sent\" on the order when the corrected model goes out.",
              "https://woolet.co/en/admin/bespoke",
            ],
          },
        });
      } catch (e) {
        console.error("[bespoke-balance] revision alert failed", e);
      }
      return json({ ok: true, state: "correction_requested", correctionsUsed: n, correctionsLeft: Math.max(0, MAX_MODEL_CORRECTIONS - n) });
    }

    if (action === "revision") {
      if (state !== "awaiting_payment" && state !== "revision_requested") return json({ error: "not_open", state }, 409);
      if (revisions.length >= MAX_REVISIONS) return json({ error: "too_many_revisions" }, 409);
      const note = String(body.note ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, "").trim().slice(0, 2000);
      if (note.length < 3) return json({ error: "note_required" }, 400);

      const { error: insErr } = await supabase.from("bespoke_model_revisions").insert({ order_id: order.id, note });
      if (insErr) throw insErr;
      try {
        await sendTemplateEmailAndLog("bespoke-support-alert", undefined, {
          idempotencyKey: `bespoke-revision-${order.id}-${revisions.length + 1}`,
          templateData: {
            heading: `3D model correction requested - ${ref}`,
            lines: [
              `${order.customer_name ?? ""} <${order.customer_email}>`,
              `Request: ${note}`,
              "The 14-day clock is paused until you press \"Model sent\" on the order again.",
              "https://woolet.co/en/admin/bespoke",
            ],
          },
        });
      } catch (e) {
        console.error("[bespoke-balance] revision alert failed", e);
      }
      return json({ ok: true, state: "revision_requested" });
    }

    if (action === "checkout") {
      if (state === "revision_requested") return json({ error: "correction_open", state }, 409);
      if (state !== "awaiting_payment") return json({ error: "not_open", state }, 409);
      const balanceCents = Number(order.balance_cents);
      if (!Number.isInteger(balanceCents) || balanceCents < 100) return json({ error: "no_balance" }, 409);
      const returnUrl = String(body.returnUrl ?? "");
      if (!RETURN_URL_RE.test(returnUrl)) return json({ error: "invalid_return_url" }, 400);

      const env: StripeEnv = order.environment === "sandbox" ? "sandbox" : "live";
      const stripe = createStripeClient(env);
      const orderMeta = (order.metadata ?? {}) as Record<string, unknown>;
      const meta: Record<string, string> = {
        flow: "bespoke_balance",
        order_id: order.id,
        order_ref: ref,
        deposit_session_id: order.stripe_session_id,
        order_total_usd: ((order.total_cents ?? 0) / 100).toFixed(2),
        frame: String(order.frame_id ?? ""),
        frame_name: String(order.frame_name ?? "Woolet Bespoke"),
      };
      for (const k of ATTRIBUTION_KEYS) {
        const v = orderMeta[k];
        if (typeof v === "string" && v && v.length <= 500) meta[k] = v;
      }
      const name = `${order.frame_name ?? "Woolet Bespoke"} - balance (${ref})`;
      const note = v2
        ? `You are accepting your visualization. The workshop draws your 3D model after this payment. Not refundable. Deposit already paid: ${formatUsdCents(order.deposit_cents)}.`
        : `You are approving your 3D model. Production starts after this payment. Deposit already paid: ${formatUsdCents(order.deposit_cents)}.`;

      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name, description: note },
              unit_amount: balanceCents,
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        allow_promotion_codes: true,
        ui_mode: "embedded_page",
        return_url: returnUrl,
        customer_email: String(order.customer_email).slice(0, 200),
        // Orders paid before the deposit checkout asked for a phone have none;
        // the courier needs it, so the balance payment collects it once.
        ...(!String(order.shipping_phone ?? "").trim() && { phone_number_collection: { enabled: true } }),
        custom_text: { submit: { message: note } },
        payment_intent_data: { description: name, metadata: meta },
        metadata: meta,
      });
      return json({ clientSecret: session.client_secret, sessionId: session.id, amountCents: balanceCents });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (err) {
    console.error("[bespoke-balance]", err instanceof Error ? err.message : err);
    return json({ error: "server_error" }, 500);
  }
});
