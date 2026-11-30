import { createClient } from "npm:@supabase/supabase-js@2";
import { type StripeEnv, createStripeClient, verifyWebhook } from "../_shared/stripe.ts";
import { sendTemplateEmailAndLog } from "../_shared/transactional-email-templates/send-and-log.ts";
import { formatShipLine, importDutyNote } from "../_shared/import-duties.ts";
import { generateOrderPreview } from "../_shared/bespoke-preview.ts";
import { buildInterviewBookingUrl } from "../_shared/bespoke-case.ts";
import { ensurePaidStage } from "../_shared/bespoke-stage.ts";
import { BALANCE_WINDOW_DAYS, formatUsdCents } from "../_shared/bespoke-balance.ts";
import { MAX_MODEL_CORRECTIONS, PREVIEW_WINDOW_DAYS } from "../_shared/bespoke-flow.ts";
import { parseConsentFlag, sendOpenAiEvent } from "../_shared/openai-capi.ts";
import { parseGaClientReference } from "../_shared/ga-client-reference.ts";
import { balancePaymentDetails } from "../_shared/bespoke-balance-payment.ts";


// `ReturnType<typeof createClient>` instantiates the generic factory's defaults
// and collapses every table payload to `never`, so take the type from a real
// (non-generic) call site instead.
const makeSupabase = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
let _supabase: ReturnType<typeof makeSupabase> | null = null;
function getSupabase() {
  if (!_supabase) _supabase = makeSupabase();
  return _supabase;
}

const MAILERLITE_GROUP_FOUNDING_MEMBER = "192253863081805451";
// 1 € reservations from the German Payment Link (EUR). Until 20.11.2026 they landed
// in the English $1 group and would have received the English Founder sequence.
const MAILERLITE_GROUP_RESERVED_DE = "199058376703869960"; // Woolet Reserved DE
const META_GRAPH_VERSION = "v21.0";

const sha256Hex = async (input: string): Promise<string> => {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Fire a server-side Purchase event to Meta Conversions API using attribution
 * baked into Stripe session metadata at checkout creation time
 * (fbp, fbc, IP, UA, event_id). Browser-side InitiateCheckout fired with the
 * same event_id so Meta deduplicates against this Purchase too if the buyer
 * lingered on the success page long enough for a browser Purchase to fire.
 */
async function fireMetaPurchase(session: any, eventName: string = "Purchase") {
  const pixelId = Deno.env.get("META_PIXEL_ID");
  const accessToken = Deno.env.get("META_CAPI_ACCESS_TOKEN");
  if (!pixelId || !accessToken) {
    console.warn("[payments-webhook] Meta CAPI not configured, skipping Purchase");
    return;
  }

  // Never send Stripe test-mode (sandbox) sessions to Meta - test orders would
  // be counted as real purchases and pollute ad optimisation.
  if (session?.livemode === false || String(session?.id ?? "").startsWith("cs_test_")) {
    console.log(`[payments-webhook] test-mode session, skipping Meta ${eventName}`);
    return;
  }

  const meta = (session?.metadata ?? {}) as Record<string, string>;
  const email: string | undefined =
    session?.customer_details?.email || session?.customer_email || meta.email;
  const phone: string | undefined = session?.customer_details?.phone;
  const country: string | undefined = session?.customer_details?.address?.country;

  // Fallback attribution from waitlist signup — keyed by email — so a Purchase
  // can still be matched to fbp/fbc/IP/UA even when the buyer paid from a
  // different device or after cookies expired.
  let waitlist: Record<string, string | null> | null = null;
  if (email) {
    const { data } = await getSupabase()
      .from("waitlist_attribution")
      .select("fbp,fbc,ip_address,user_agent,event_source_url,meta_event_id,ttclid,rdt_uuid")
      .eq("email", email.trim().toLowerCase())
      .maybeSingle();
    waitlist = (data as Record<string, string | null> | null) ?? null;
  }

  const pick = (a?: string | null, b?: string | null) => a || b || undefined;

  const userData: Record<string, unknown> = {};
  if (email) userData.em = [await sha256Hex(email.trim().toLowerCase())];
  if (phone) userData.ph = [await sha256Hex(phone.replace(/[^\d]/g, ""))];
  if (country) userData.country = [await sha256Hex(country.trim().toLowerCase().slice(0, 2))];
  const fbp = pick(meta.meta_fbp, waitlist?.fbp);
  const fbc = pick(meta.meta_fbc, waitlist?.fbc);
  const ip = pick(meta.meta_client_ip_address, waitlist?.ip_address);
  const ua = pick(meta.meta_client_user_agent, waitlist?.user_agent);
  if (fbp) userData.fbp = fbp;
  if (fbc) userData.fbc = fbc;
  if (ip) userData.client_ip_address = ip;
  if (ua) userData.client_user_agent = ua;

  const value = session?.amount_total ? session.amount_total / 100 : 0;
  const currency = (session?.currency ?? "usd").toLowerCase();

  const event = {
    event_name: eventName,
    // Purchase dedupes with the browser pixel; any other event (the Bespoke
    // balance) is server-only and must not reuse the deposit's event id.
    event_id: eventName === "Purchase" ? meta.meta_event_id || session.id : session.id,
    event_time: Math.floor(Date.now() / 1000),
    action_source: "website",
    event_source_url: meta.meta_event_source_url || waitlist?.event_source_url || undefined,
    user_data: userData,
    custom_data: {
      value,
      currency,
      order_id: session.id,
      content_ids: meta.recommended_sku ? [meta.recommended_sku] : undefined,
      content_type: "product",
      num_items: 1,
      ...(meta.paid_source ? { paid_source: meta.paid_source } : {}),
    },
  };

  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`;
  let metaStatus: "sent" | "error" = "sent";
  let metaDetail: unknown = null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: [event] }),
    });
    const text = await res.text();
    metaDetail = { http: res.status, body: text.slice(0, 500) };
    if (!res.ok) {
      metaStatus = "error";
      console.error("[meta-capi:purchase] graph error", res.status, text);
    } else {
      console.log("[meta-capi:purchase] sent", session.id, text.slice(0, 200));
    }
  } catch (err) {
    metaStatus = "error";
    metaDetail = String(err);
    console.error("[meta-capi:purchase] fetch failed", err);
  }

  try {
    await getSupabase().from("server_event_log").insert({
      source: "payments-webhook",
      event_name: eventName,
      event_id: event.event_id,
      email_hash: email ? await sha256Hex(email.trim().toLowerCase()) : null,
      phone_hash: phone ? await sha256Hex(phone.replace(/[^\d]/g, "")) : null,
      event_source_url: event.event_source_url ?? null,
      client_ip: ip ?? null,
      user_agent: ua ?? null,
      fbp: fbp ?? null,
      fbc: fbc ?? null,
      custom_data: event.custom_data,
      user_data_hashed: {
        em: userData.em ?? null,
        ph: userData.ph ?? null,
        country: userData.country ?? null,
      },
      destinations: { meta: { status: metaStatus, detail: metaDetail } },
      request_summary: {
        stripe_session_id: session.id,
        stripe_payment_intent: session.payment_intent ?? null,
        amount_total: session.amount_total ?? null,
        currency: session.currency ?? null,
      },
      status: metaStatus,
    });
  } catch (logErr) {
    console.error("[server_event_log] insert failed", logErr);
  }
}

/**
 * Server-side GA4 Measurement Protocol conversion. Live only, never throws.
 * Uses the browser's GA ids from Stripe metadata when present so the
 * conversion joins the visitor's real session; otherwise a stable
 * email-derived client_id (counted but unattributed).
 */
async function fireGa4Conversion(
  session: any,
  env: StripeEnv,
  flow: "reservation" | "bespoke" | "bespoke_balance" | "founder",
  paidSource: string,
) {
  if (env !== "live") return;
  const eventName = "purchase";
  const logName = flow === "bespoke" ? "GA4Purchase" : flow === "bespoke_balance" ? "GA4BespokeBalance" : flow === "founder" ? "GA4FounderEdition" : "GA4Reservation";
  let status: "sent" | "error" | "skipped" = "sent";
  let http: number | null = null;
  let email: string | undefined;
  try {
    const measurementId = Deno.env.get("GA4_MEASUREMENT_ID");
    const apiSecret = Deno.env.get("GA4_API_SECRET");
    const meta = (session?.metadata ?? {}) as Record<string, string>;
    email = session?.customer_details?.email || session?.customer_email || meta.email;
    if (!measurementId || !apiSecret) {
      status = "skipped";
      console.warn("[ga4] not configured, skipping", session?.id);
    } else {
      const fallback = !meta.ga_client_id;
      const clientId = meta.ga_client_id || meta.wlt_visitor_id ||
        `${(await sha256Hex((email ?? session.id).trim().toLowerCase())).slice(0, 10)}.${Math.floor(Date.now() / 1000)}`;
      const value = (session?.amount_total ?? 0) / 100;
      const currency = String(session?.currency ?? "usd").toUpperCase();
      const params: Record<string, unknown> = {
        transaction_id: session.id,
        value,
        currency,
        engagement_time_msec: 1,
        paid_source: paidSource,
      };
      if (fallback) params.attr_fallback = true;
      const sid = Number(meta.ga_session_id);
      if (meta.ga_session_id && Number.isFinite(sid)) params.session_id = sid;
      if (flow === "reservation") {
        params.items = [{ item_id: "reservation_1usd", item_name: "Founder reservation $1", item_category: "reservation", price: value, quantity: 1 }];
      }
      if (flow === "founder") {
        params.items = [{ item_id: "founder_009_black_24", item_name: "Founder Edition 009 Black", item_category: "founder_edition", price: value, quantity: 1 }];
      }
      if (flow === "bespoke") {
        // Deposit plan: this purchase is the deposit; the balance arrives later
        // as a second purchase (flow "bespoke_balance"), so GA4 revenue adds up
        // to the order total and each stage can be told apart.
        const deposit = meta.payment_plan === "deposit";
        if (deposit) {
          params.payment_stage = "deposit";
          const orderTotal = Number(meta.order_total_usd);
          if (Number.isFinite(orderTotal)) params.order_total = orderTotal;
        }
        params.items = [{
          item_id: meta.frame || "bespoke",
          item_name: meta.frame_name || "Woolet Bespoke",
          item_category: deposit ? "bespoke_deposit" : "bespoke",
          price: value,
          quantity: 1,
        }];
      }
      if (flow === "bespoke_balance") {
        params.payment_stage = "balance";
        const orderTotal = Number(meta.order_total_usd);
        if (Number.isFinite(orderTotal)) params.order_total = orderTotal;
        params.items = [{
          item_id: meta.frame || "bespoke",
          item_name: meta.frame_name || "Woolet Bespoke",
          item_category: "bespoke_balance",
          price: value,
          quantity: 1,
        }];
      }
      const res = await fetch(
        `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: clientId, events: [{ name: eventName, params }] }),
        },
      );
      http = res.status;
      await res.text().catch(() => "");
      if (!res.ok) status = "error";
      console.log(`[ga4] ${eventName} ${session.id} http=${res.status}`);
    }
  } catch (err) {
    status = "error";
    console.error("[ga4] send failed", err);
  }
  try {
    await getSupabase().from("server_event_log").insert({
      source: "payments-webhook",
      event_name: logName,
      event_id: session?.id ?? null,
      email_hash: email ? await sha256Hex(email.trim().toLowerCase()) : null,
      custom_data: { paid_source: paidSource, value: (session?.amount_total ?? 0) / 100 },
      destinations: { ga4: { status, http } },
      request_summary: {
        stripe_session_id: session?.id ?? null,
        amount_total: session?.amount_total ?? null,
        currency: session?.currency ?? null,
        has_ga_client_id: Boolean(session?.metadata?.ga_client_id),
        has_ga_session_id: Boolean(session?.metadata?.ga_session_id),
        ga_cid_src: session?.metadata?.ga_cid_src ?? null,
        ga_cookie_shape: session?.metadata?.ga_cookie_shape ?? null,
      },
      status,
    });
  } catch (logErr) {
    console.error("[server_event_log] insert failed", logErr);
  }
}


// MailerLite date fields expect "YYYY-MM-DD HH:mm:ss" (UTC).
function mlDate(d = new Date()): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

const MAILERLITE_GROUP_BESPOKE_PAID = "198574811187774976";

/** Fire-and-forget: add a paid Bespoke buyer to the Bespoke onboarding group. */
async function tagMailerLiteBespokePaid(input: {
  email: string;
  name: string;
  country: string;
  sessionId: string;
  orderId: string | null;
  summary: string;
  lensTint: string;
  caseNo: string | null;
  bookingUrl: string | null;
}) {
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    try {
      const field = await fetch("https://connect.mailerlite.com/api/fields", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ name: "bespoke_lens_tint", type: "text" }),
      });
      if (!field.ok && field.status !== 422) console.error("[mailerlite:bespoke] field ensure failed", field.status);
    } catch (e) {
      console.error("[mailerlite:bespoke] field ensure failed", e);
    }
    const onboardingUrl =
      `https://woolet.co/en/bespoke/measurements?sid=${encodeURIComponent(input.sessionId)}` +
      `&utm_source=ml&utm_medium=email&utm_campaign=bespoke_onboarding`;
    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        email: input.email,
        status: "active",
        groups: [MAILERLITE_GROUP_BESPOKE_PAID],
        fields: {
          name: input.name,
          country: input.country,
          paid_ref: input.sessionId,
          bespoke_order_ref: input.orderId ? `WLT-${input.orderId.slice(0, 8).toUpperCase()}` : "",
          // The case number follows the order to delivery; the ref above is a
          // legacy alias kept so existing automations keep matching.
          bespoke_case_no: input.caseNo ?? "",
          bespoke_booking_url: input.bookingUrl ?? "",
          bespoke_onboarding_url: onboardingUrl,
          bespoke_order_summary: input.summary,
          bespoke_lens_tint: input.lensTint,
          bespoke_paid_at: mlDate(),
        },
      }),
    });
    if (res.ok) {
      // Paid: leave "Bespoke Saved Design" so its sequence stops (the automation
      // exits subscribers who no longer match the trigger group).
      try {
        const json = await res.clone().json();
        const subscriberId = json?.data?.id;
        if (subscriberId) {
          await fetch(`https://connect.mailerlite.com/api/subscribers/${subscriberId}/groups/203419177747220382`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${apiKey}` },
          });
        }
      } catch (e) {
        console.error("[mailerlite:bespoke] saved-design group removal failed", e);
      }
    }
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite:bespoke] non-ok", res.status, bodyText);
      try {
        await getSupabase().from("server_event_log").insert({
          source: "payments-webhook",
          event_name: "MailerLiteBespokeTagFailed",
          status: "error",
          request_summary: { stripe_session_id: input.sessionId },
          error: bodyText,
        });
      } catch (logErr) {
        console.error("[server_event_log] insert failed", logErr);
      }
    }
  } catch (e) {
    console.error("[mailerlite:bespoke] error", e);
  }
}


/**
 * Abandoned $1 checkout: store the Stripe recovery URL (always the newest) and
 * the FIRST abandonment timestamp (never overwritten — the sequence keys off it).
 * Fire-and-forget: failures are logged, never thrown.
 */
async function markMailerLiteAbandonedCheckout(
  email: string,
  recoveryUrl: string,
  sessionId: string,
  expiredAt: Date,
) {
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    // Look up the subscriber so we don't clobber an existing first-abandon stamp.
    let existingStart: string | null = null;
    try {
      const lookup = await fetch(
        `https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      if (lookup.ok) {
        const json = await lookup.json();
        const v = json?.data?.fields?.started_1usd_checkout;
        if (typeof v === "string" && v.trim()) existingStart = v;
      }
    } catch (e) {
      console.error("[mailerlite] abandon lookup failed", e);
    }

    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        email,
        fields: {
          usd1_recovery_url: recoveryUrl,
          ...(existingStart ? {} : { started_1usd_checkout: mlDate(expiredAt) }),
        },
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite] abandon non-ok", res.status, bodyText);
      try {
        await getSupabase().from("server_event_log").insert({
          source: "payments-webhook",
          event_name: "MailerLiteAbandonUpdateFailed",
          status: "error",
          request_summary: { stripe_session_id: sessionId },
          error: bodyText,
        });
      } catch (logErr) {
        console.error("[server_event_log] insert failed", logErr);
      }
    }
  } catch (e) {
    console.error("[mailerlite] abandon error", e);
  }
}

/**
 * German 1 € reservation opened but not paid (21.11.2026). Field-only update:
 * `eur1_recovery_open` puts the subscriber into the German recovery segment,
 * `started_1eur_checkout` keeps the first abandon date. Separate fields so the
 * English $1 recovery sequence never fires for a German lead.
 * Skipped when the subscriber has already paid (a second session can be paid
 * before the first one expires). Fire-and-forget: never rethrows.
 */
async function markMailerLiteAbandonedCheckoutDe(email: string, sessionId: string, expiredAt: Date) {
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    let existingStart = false;
    try {
      const lookup = await fetch(
        `https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      if (lookup.ok) {
        const fields = (await lookup.json())?.data?.fields ?? {};
        const isSet = (v: unknown) => typeof v === "string" && v.trim() !== "";
        if (isSet(fields.paid_1usd) || isSet(fields.founder_paid_at)) return;
        existingStart = isSet(fields.started_1eur_checkout);
      } else {
        await lookup.text();
      }
    } catch (e) {
      console.error("[mailerlite] de abandon lookup failed", e);
    }

    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        email,
        fields: {
          eur1_recovery_open: "1",
          ...(existingStart ? {} : { started_1eur_checkout: mlDate(expiredAt) }),
        },
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite] de abandon non-ok", res.status, bodyText);
      try {
        await getSupabase().from("server_event_log").insert({
          source: "payments-webhook",
          event_name: "MailerLiteAbandonUpdateFailed",
          status: "error",
          request_summary: { stripe_session_id: sessionId, market: "de" },
          error: bodyText,
        });
      } catch (logErr) {
        console.error("[server_event_log] insert failed", logErr);
      }
    } else {
      await res.text();
    }
  } catch (e) {
    console.error("[mailerlite] de abandon error", e);
  }
}

const MAILERLITE_GROUP_BESPOKE_SAVED = "203419177747220382"; // Bespoke Saved Design
const BESPOKE_DESIGN_URL_RE = /^https:\/\/woolet\.co\/en\/bespoke\/configurator\?[\w=&%.\-]{1,400}$/;

/**
 * Abandoned Bespoke checkout: the buyer reached Stripe with a known email and
 * the session expired unpaid. They join "Bespoke Saved Design", whose sequence
 * links back to their exact build. Follow-ups stay off for EU buyers (no opt-in).
 */
async function handleBespokeCheckoutExpired(session: any) {
  const email = String(session?.customer_details?.email || session?.customer_email || "").trim().toLowerCase();
  const designUrl = String(session?.metadata?.bespoke_design_url ?? "");
  if (!email || !BESPOKE_DESIGN_URL_RE.test(designUrl)) {
    console.log("[payments-webhook] bespoke expired without email/design url", session?.id);
    return;
  }
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  const EU = new Set(["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE","IT","LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE","IS","LI","NO","GB","CH"]);
  const country = String(session?.customer_details?.address?.country ?? "").toUpperCase();
  try {
    // A buyer who paid in another session must not get "your build is waiting".
    const lookup = await fetch(`https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    let existingFollowups = "";
    if (lookup.ok) {
      const json = await lookup.json();
      const groups: Array<{ id: string }> = json?.data?.groups ?? [];
      if (groups.some((g) => String(g.id) === MAILERLITE_GROUP_BESPOKE_PAID)) return;
      existingFollowups = String(json?.data?.fields?.bespoke_followups ?? "");
    }
    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        email,
        groups: [MAILERLITE_GROUP_BESPOKE_SAVED],
        fields: {
          bespoke_design_url: designUrl,
          bespoke_design_summary: String(session?.metadata?.bespoke_design_summary ?? "").slice(0, 200),
          bespoke_saved_from: "abandoned_checkout",
          // Keep an explicit opt-in; otherwise follow-ups only outside the EU.
          bespoke_followups: existingFollowups === "yes" ? "yes" : (country && !EU.has(country) ? "yes" : "no"),
        },
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite:bespoke-abandon] non-ok", res.status, bodyText);
      await getSupabase().from("server_event_log").insert({
        source: "payments-webhook",
        event_name: "MailerLiteBespokeAbandonFailed",
        status: "error",
        request_summary: { stripe_session_id: session?.id },
        error: bodyText,
      });
    }
  } catch (e) {
    console.error("[mailerlite:bespoke-abandon] error", e);
  }
}

const MAILERLITE_GROUP_FOUNDER_SITE = "203832734069556872"; // Founder Edition Paid · woolet.co
// German orders from /de/founders (metadata.market = "de") get the German confirmation.
const MAILERLITE_GROUP_FOUNDER_SITE_DE = "204695386615449129"; // Founder Edition Paid DE · woolet.co

/** Founder Edition pre-order paid on woolet.co: MailerLite group (confirmation automation) + order log. */
async function handleFounderEditionCompleted(session: any, env: StripeEnv, paidSource: string) {
  const cd = session?.customer_details ?? {};
  const email = String(cd.email || session?.customer_email || "").trim().toLowerCase();
  const ship = session?.collected_information?.shipping_details ?? session?.shipping_details ?? null;
  const addr = (ship?.address ?? cd.address ?? {}) as Record<string, string | null>;
  try {
    await getSupabase().from("server_event_log").insert({
      source: "payments-webhook",
      event_name: "FounderEditionPaid",
      event_id: session.id,
      status: "ok",
      custom_data: { paid_source: paidSource, value: (session?.amount_total ?? 0) / 100 },
      request_summary: {
        stripe_session_id: session.id,
        stripe_payment_intent: session.payment_intent ?? null,
        environment: env,
        email_domain: email.split("@")[1] ?? null,
        ship_country: addr.country ?? null,
      },
    });
  } catch (e) {
    console.error("[server_event_log] founder insert failed", e);
  }
  // Internal alert to support@woolet.co (template "founder-order-admin"), every paid order.
  const orderRef = `WLT-FE-${String(session.id).slice(-8).toUpperCase()}`;
  const shipLine = [
    ship?.name || cd.name,
    addr.line1,
    addr.line2,
    [addr.postal_code, addr.city].filter(Boolean).join(" "),
    addr.state,
    addr.country,
  ].filter((v) => typeof v === "string" && v.trim()).join(", ");
  try {
    await sendTemplateEmailAndLog("founder-order-admin", undefined, {
      idempotencyKey: `founder-order-admin-${session.id}`,
      templateData: {
        orderRef,
        customerName: ship?.name || cd.name || "",
        customerEmail: email,
        phone: String(ship?.phone || cd.phone || ""),
        address: shipLine,
        country: addr.country ?? "",
        amountFormatted: formatAmount(session.amount_total, session.currency),
        paidSource,
        adminUrl: "https://woolet.co/en/admin/founders",
        stripeUrl: session.payment_intent
          ? `https://dashboard.stripe.com/${env === "sandbox" ? "test/" : ""}payments/${session.payment_intent}`
          : "",
      },
    });
  } catch (e) {
    console.error("[payments-webhook:founder] admin alert failed", e);
  }

  // Order confirmation to the buyer (transactional, every paid order): order
  // number, model, address and the import duty note for their country.
  // German orders keep their German MailerLite confirmation instead.
  if (email && session?.metadata?.market !== "de") {
    try {
      await sendTemplateEmailAndLog("founder-order-customer", email, {
        idempotencyKey: `founder-order-customer-${session.id}`,
        templateData: {
          customerName: ship?.name || cd.name || "",
          orderRef,
          amountFormatted: formatAmount(session.amount_total, session.currency),
          address: shipLine,
          phone: String(ship?.phone || cd.phone || ""),
          dutyNote: importDutyNote(addr.country),
        },
      });
    } catch (e) {
      console.error("[payments-webhook:founder] customer confirmation failed", e);
    }
  }

  if (!email || env === "sandbox") return;
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    for (const name of ["founder_paid_at", "founder_order_ref", "founder_ship_address", "founder_ship_phone"]) {
      const f = await fetch("https://connect.mailerlite.com/api/fields", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ name, type: "text" }),
      });
      await f.text();
    }
    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        email,
        status: "active",
        groups: [session?.metadata?.market === "de" ? MAILERLITE_GROUP_FOUNDER_SITE_DE : MAILERLITE_GROUP_FOUNDER_SITE],
        fields: {
          name: ship?.name || cd.name || "",
          country: addr.country ?? "",
          founder_paid_at: mlDate(),
          founder_order_ref: `WLT-FE-${String(session.id).slice(-8).toUpperCase()}`,
          // Full address goes into the confirmation email so the buyer can check it.
          founder_ship_address: [
            ship?.name || cd.name,
            addr.line1,
            addr.line2,
            [addr.postal_code, addr.city].filter(Boolean).join(" "),
            addr.state,
            addr.country,
          ].filter((v) => typeof v === "string" && v.trim()).join(", ").slice(0, 500),
          founder_ship_phone: String(ship?.phone || cd.phone || "").slice(0, 40),
          paid_source: paidSource,
          ...(session?.metadata?.market === "de" ? { eur1_recovery_open: "" } : {}),
        },
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite:founder] non-ok", res.status, bodyText);
      await getSupabase().from("server_event_log").insert({
        source: "payments-webhook",
        event_name: "MailerLiteFounderTagFailed",
        status: "error",
        request_summary: { stripe_session_id: session.id },
        error: bodyText,
      });
    }
  } catch (e) {
    console.error("[mailerlite:founder] error", e);
  }
}

async function handleCheckoutExpired(session: any) {
  // Unpaid Founder Edition sessions must not enter the $1 abandoned-checkout fields.
  if (session?.metadata?.flow === "founder_edition") return;
  // An unpaid balance session is not an abandoned $1 checkout; the model page
  // opens a new one and bespoke-balance-cron owns the reminder.
  if (session?.metadata?.flow === "bespoke_balance") return;
  if (session?.metadata?.flow === "bespoke") {
    await handleBespokeCheckoutExpired(session);
    return;
  }
  // German 1 € reservation: own fields and a German recovery email. The session is
  // only created when the visitor taps "Für 1 € reservieren" (user_initiated), and
  // the email is always prefilled from step 1, so the engagement test below (typed
  // email, name, address) cannot apply here.
  if (session?.metadata?.market === "de") {
    const deEmail = String(session?.customer_details?.email || session?.customer_email || "").trim().toLowerCase();
    if (session?.metadata?.user_initiated !== "1" || !deEmail) return;
    const deExpiredAt = session?.expires_at ? new Date(session.expires_at * 1000) : new Date();
    await markMailerLiteAbandonedCheckoutDe(deEmail, session.id, deExpiredAt);
    return;
  }
  // Count a $1 checkout as abandoned when the visitor clicked pay (sessions are
  // only created on a tap, user_initiated=1). Pre-created sessions are ignored.
  // The form-engagement test below is kept for logging only: Stripe does not
  // return what a visitor typed on an expired session, so requiring it blocked
  // every abandonment from 27.09 to 26.11.2026 (226 sessions, 0 recoveries).
  const cd = session?.customer_details ?? {};
  const addr = cd?.address ?? {};
  const cdEmail = String(cd?.email ?? "").trim().toLowerCase();
  const prefilled = String(session?.customer_email ?? "").trim().toLowerCase();
  const engaged = Boolean(
    (cdEmail && cdEmail !== prefilled) || cd?.name || cd?.phone ||
    (addr && Object.values(addr).some((v) => typeof v === "string" && v.trim())),
  );
  const userInitiated = session?.metadata?.user_initiated === "1";
  if (!userInitiated) {
    try {
      await getSupabase().from("server_event_log").insert({
        source: "payments-webhook",
        event_name: "CheckoutExpiredIgnored",
        status: "skipped",
        request_summary: {
          stripe_session_id: session?.id,
          reason: "not_user_initiated",
          engaged,
        },
      });
    } catch (e) {
      console.error("[server_event_log] insert failed", e);
    }
    return;
  }
  const email: string | undefined =
    session?.customer_details?.email ||
    session?.customer_email ||
    session?.metadata?.email;
  const recoveryUrl: string | undefined = session?.after_expiration?.recovery?.url;
  if (!email || !recoveryUrl) {
    console.log("[payments-webhook] expired session without email/recovery url", session?.id);
    return;
  }
  const expiredAt = session?.expires_at ? new Date(session.expires_at * 1000) : new Date();
  await markMailerLiteAbandonedCheckout(email, recoveryUrl, session.id, expiredAt);
}

/**
 * Declined $1 payment: field-only MailerLite update (no group, no status) so we
 * can never clobber group membership. Fire-and-forget: never rethrows.
 */
async function handlePaymentFailed(paymentIntent: any) {
  if (["bespoke", "bespoke_balance", "founder_edition"].includes(paymentIntent?.metadata?.flow)) return;
  // Declined German 1 € payments must not enter the English $1 recovery fields.
  if (paymentIntent?.metadata?.market === "de") return;

  const charge = paymentIntent?.charges?.data?.[0] ?? paymentIntent?.latest_charge ?? null;
  const email: string | undefined =
    paymentIntent?.receipt_email ||
    paymentIntent?.metadata?.email ||
    (typeof charge === "object" ? charge?.billing_details?.email : undefined);

  const declineCode: string =
    (typeof charge === "object" ? charge?.outcome?.reason : undefined) ||
    (typeof charge === "object" ? charge?.outcome?.network_decline_code : undefined) ||
    paymentIntent?.last_payment_error?.decline_code ||
    "unknown";

  if (!email) {
    console.log("[payments-webhook] payment_intent.payment_failed without email", paymentIntent?.id);
    return;
  }

  try {
    await getSupabase().from("server_event_log").insert({
      source: "payments-webhook",
      event_name: "PaymentDeclined",
      status: "ok",
      request_summary: {
        payment_intent_id: paymentIntent?.id ?? null,
        decline_code: declineCode,
        email_domain: email.split("@")[1] ?? null,
      },
    });
  } catch (logErr) {
    console.error("[server_event_log] insert failed", logErr);
  }

  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    // Idempotent field creation (MailerLite 422s when a field already exists).
    for (const field of [
      { name: "usd1_declined_at", type: "text" },
      { name: "usd1_decline_code", type: "text" },
    ]) {
      try {
        await fetch("https://connect.mailerlite.com/api/fields", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(field),
        });
      } catch (e) {
        console.error("[mailerlite] field ensure failed", field.name, e);
      }
    }

    // Don't overwrite the first decline timestamp.
    let existingDeclined: string | null = null;
    try {
      const lookup = await fetch(
        `https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      if (lookup.ok) {
        const json = await lookup.json();
        const v = json?.data?.fields?.usd1_declined_at;
        if (typeof v === "string" && v.trim()) existingDeclined = v;
      }
    } catch (e) {
      console.error("[mailerlite] decline lookup failed", e);
    }

    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        email,
        fields: {
          ...(existingDeclined ? {} : { usd1_declined_at: mlDate() }),
          usd1_decline_code: declineCode,
        },
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite] decline non-ok", res.status, bodyText);
      try {
        await getSupabase().from("server_event_log").insert({
          source: "payments-webhook",
          event_name: "MailerLiteDeclineUpdateFailed",
          status: "error",
          request_summary: { payment_intent_id: paymentIntent?.id ?? null },
          error: bodyText,
        });
      } catch (logErr) {
        console.error("[server_event_log] insert failed", logErr);
      }
    }
  } catch (e) {
    console.error("[mailerlite] decline error", e);
  }
}

function daysToPay(firstSeen?: string, paidAt = Date.now()): number | null {
  const t = firstSeen ? Date.parse(firstSeen) : NaN;
  if (!Number.isFinite(t) || t > paidAt) return null;
  return Math.floor((paidAt - t) / 86400000);
}

async function saveReservationAttribution(session: any, email: string, meta: Record<string, string>, env: StripeEnv) {
  try {
    const paidAt = session?.created ? session.created * 1000 : Date.now();
    const fs = meta.first_seen_at && Number.isFinite(Date.parse(meta.first_seen_at)) ? meta.first_seen_at : null;
    const tc = Number(meta.touch_count);
    const row = {
      session_id: session.id,
      email,
      amount: session.amount_total ?? null,
      currency: (session.currency ?? "usd").toLowerCase(),
      paid_at: new Date(paidAt).toISOString(),
      environment: env,
      visitor_id: meta.wlt_visitor_id || null,
      first_touch: meta.first_touch || null,
      last_touch: meta.last_touch || null,
      first_landing: meta.first_landing || null,
      first_seen_at: fs,
      days_to_pay: daysToPay(fs ?? undefined, paidAt),
      touch_count: Number.isFinite(tc) && tc > 0 ? tc : null,
    };
    const { error } = await getSupabase().from("reservation_attribution").upsert(row, { onConflict: "session_id" });
    if (error) console.error("[reservation_attribution] upsert failed", error);
  } catch (e) {
    console.error("[reservation_attribution] error", e);
  }
}

async function tagMailerLiteFoundingMember(
  email: string,
  sessionId: string,
  recommendedSku?: string,
  paidSource?: string,
  paidMeta: Record<string, string> = {},
  market?: string,
) {
  const apiKey = Deno.env.get("MAILERLITE_API_KEY");
  if (!apiKey) return;
  try {
    for (const name of ["paid_source", "paid_utm_content", "paid_gclid"]) {
      try {
        const field = await fetch("https://connect.mailerlite.com/api/fields", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ name, type: "text" }),
        });
        if (!field.ok && field.status !== 422) console.error("[mailerlite] field ensure failed", name, field.status);
      } catch (e) {
        console.error("[mailerlite] field ensure failed", name, e);
      }
    }
    // Fill-if-empty UTM fields from the session's last touch (instant-form
    // leads never went through mailerlite-subscribe, so these stay blank).
    const utmFill: Record<string, string> = {};
    const candidates: Record<string, string | undefined> = {
      utm_source: paidMeta.lt_utm_source || paidMeta.utm_source,
      utm_medium: paidMeta.lt_utm_medium || paidMeta.utm_medium,
      utm_campaign: paidMeta.lt_utm_campaign || paidMeta.utm_campaign,
      utm_content: paidMeta.lt_utm_content || paidMeta.utm_content,
      utm_term: paidMeta.lt_utm_term || paidMeta.utm_term,
    };
    if (Object.values(candidates).some(Boolean)) {
      let existing: Record<string, unknown> = {};
      try {
        const g = await fetch(`https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (g.ok) existing = (await g.json())?.data?.fields ?? {};
        else await g.text();
      } catch (e) {
        console.error("[mailerlite] subscriber lookup failed", e);
      }
      for (const [k, v] of Object.entries(candidates)) {
        const cur = existing[k];
        if (v && (cur === null || cur === undefined || cur === "")) utmFill[k] = String(v).slice(0, 500);
      }
    }
    // Journey: first_* only if empty, last_touch/days_to_pay always.
    const journeyMl: Record<string, string> = {};
    for (const name of ["first_touch", "first_landing", "first_seen_at", "last_touch", "days_to_pay"]) {
      try {
        const f = await fetch("https://connect.mailerlite.com/api/fields", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ name, type: "text" }),
        });
        await f.text();
      } catch { /* ignore */ }
    }
    if (paidMeta.first_touch || paidMeta.last_touch) {
      let ex: Record<string, unknown> = {};
      try {
        const g = await fetch(`https://connect.mailerlite.com/api/subscribers/${encodeURIComponent(email)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (g.ok) ex = (await g.json())?.data?.fields ?? {}; else await g.text();
      } catch { /* ignore */ }
      for (const k of ["first_touch", "first_landing", "first_seen_at"]) {
        const cur = ex[k];
        if (paidMeta[k] && (cur === null || cur === undefined || cur === "")) journeyMl[k] = paidMeta[k].slice(0, 500);
      }
      if (paidMeta.last_touch) journeyMl.last_touch = paidMeta.last_touch.slice(0, 500);
      const d = daysToPay(paidMeta.first_seen_at);
      if (d !== null) journeyMl.days_to_pay = String(d);
    }
    const res = await fetch("https://connect.mailerlite.com/api/subscribers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        email,
        groups: [market === "de" ? MAILERLITE_GROUP_RESERVED_DE : MAILERLITE_GROUP_FOUNDING_MEMBER],
        fields: {
          ...utmFill,
          ...(recommendedSku ? { recommended_sku: recommendedSku } : {}),
          ...journeyMl,
          paid_ref: sessionId,
          paid_source: paidSource ?? "direct",
          paid_utm_content: paidMeta.lt_utm_content ?? "",
          paid_gclid: paidMeta.lt_gclid || paidMeta.lt_gbraid || paidMeta.lt_wbraid || "",
          // Exit condition for the abandoned-checkout recovery sequence.
          paid_1usd: mlDate(),
          usd1_recovery_url: "",
          ...(market === "de" ? { eur1_recovery_open: "" } : {}),
        },
        status: "active",
      }),
    });
    if (!res.ok) {
      const bodyText = await res.text();
      console.error("[mailerlite] non-ok", res.status, bodyText);
      try {
        await getSupabase().from("server_event_log").insert({
          source: "payments-webhook",
          event_name: "MailerLiteTagFailed",
          status: "error",
          request_summary: { stripe_session_id: sessionId },
          error: bodyText,
        });
      } catch (logErr) {
        console.error("[server_event_log] insert failed", logErr);
      }
    }
  } catch (e) {
    console.error("[mailerlite] error", e);
  }
}

const SITE_ORIGIN = "https://woolet.co";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatAmount(cents: number | null | undefined, currency: string | null | undefined): string {
  const c = cents ?? 0;
  const cur = (currency ?? "usd").toUpperCase();
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(c / 100);
  } catch {
    return `${(c / 100).toFixed(2)} ${cur}`;
  }
}

async function handleBespokeCheckoutCompleted(session: any, env: StripeEnv) {
  const email: string | undefined =
    session?.customer_details?.email ||
    session?.customer_email ||
    session?.metadata?.email;
  if (!email) {
    console.error("[payments-webhook:bespoke] session without email", session?.id);
    return;
  }

  const meta = (session?.metadata ?? {}) as Record<string, string>;
  const customerName: string | undefined = session?.customer_details?.name;
  const amountCents = session.amount_total ?? null;
  const currency = (session.currency ?? "usd").toLowerCase();
  const amountFormatted = formatAmount(amountCents, currency);
  const measurementsUrl = `${SITE_ORIGIN}/en/bespoke/measurements?sid=${encodeURIComponent(session.id)}`;

  // Prefill the shipping block from Stripe, but never overwrite a value the
  // customer already confirmed on the measurements page.
  const addr = (session?.customer_details?.address ?? {}) as Record<string, string | null>;
  const { data: existingOrder } = await getSupabase()
    .from("bespoke_orders")
    .select(
      "shipping_name, shipping_phone, shipping_line1, shipping_line2, shipping_city, shipping_state, shipping_postal_code, shipping_country",
    )
    .eq("stripe_session_id", session.id)
    .maybeSingle();
  const keep = (column: string, incoming: string | null | undefined) =>
    ((existingOrder as Record<string, string | null> | null)?.[column] ?? null) || incoming || null;
  const shippingPatch = {
    shipping_name: keep("shipping_name", customerName ?? null),
    shipping_phone: keep("shipping_phone", session?.customer_details?.phone ?? null),
    shipping_line1: keep("shipping_line1", addr.line1 ?? null),
    shipping_line2: keep("shipping_line2", addr.line2 ?? null),
    shipping_city: keep("shipping_city", addr.city ?? null),
    shipping_state: keep("shipping_state", addr.state ?? null),
    shipping_postal_code: keep("shipping_postal_code", addr.postal_code ?? null),
    shipping_country: keep("shipping_country", addr.country ?? null),
  };

  // Deposit plan: amount_cents is what Stripe charged now (the deposit).
  const usdToCents = (v: string | undefined) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
  };
  const paymentPlan: "full" | "deposit" = meta.payment_plan === "deposit" ? "deposit" : "full";
  const totalCents = usdToCents(meta.order_total_usd) ?? amountCents;
  const balanceCents = paymentPlan === "deposit" ? usdToCents(meta.balance_usd) : 0;
  const paymentPatch = {
    payment_plan: paymentPlan,
    total_cents: totalCents,
    deposit_cents: paymentPlan === "deposit" ? amountCents : null,
    balance_cents: balanceCents,
  };
  // Flow 2 (visualization first) and the consent given at checkout. Kept in a
  // patch of their own so an order is never lost to a missing column.
  const flowTwo = paymentPlan === "deposit" && meta.flow_version === "2";
  const flowPatch = {
    flow_version: flowTwo ? 2 : 1,
    preview_consent_at: flowTwo && meta.preview_consent_at ? meta.preview_consent_at : null,
    preview_consent_version: flowTwo ? meta.preview_consent_version ?? null : null,
    preview_consent_text: flowTwo ? meta.preview_consent_text ?? null : null,
  };

  const orderRow = {
        stripe_session_id: session.id,
        stripe_payment_intent_id: session.payment_intent ?? null,
        customer_email: email,
        customer_name: customerName ?? null,
        environment: env,
        amount_cents: amountCents,
        currency,
        frame_id: meta.frame ?? null,
        frame_name: meta.frame_name ?? (meta.frame ? `Woolet Bespoke — ${meta.frame}` : "Woolet Bespoke"),
        front_code: meta.front ?? null,
        temple_code: meta.temple ?? null,
        finish_id: meta.finish ?? null,
        lens_type: meta.lens_type ?? null,
        lens_tint_code: /^(PH-(BRN|GRN|GRY)|SUN-(GRY|BRN|G15|BGR))$/.test(meta.lens_tint ?? "") ? meta.lens_tint : null,
        reading_strength_mode: meta.reading_strength_mode || null,
        reading_strength: meta.reading_strength || null,
        reading_strength_left: meta.reading_strength_left || null,
        reading_strength_right: meta.reading_strength_right || null,
        source: ["ChatGPT", "Other AI assistant (Perplexity, Gemini, Claude)", "Google", "Instagram", "TikTok", "Facebook", "Friend", "Other"].includes(meta.source) ? meta.source : null,
        engraving_text: meta.engraving || null,
        ai_preview_url: meta.ai_preview_url ?? null,
        session_ref: UUID_RE.test(meta.scan_session_ref ?? "") ? meta.scan_session_ref : null,
        metadata: session.metadata ?? null,
        ...shippingPatch,
  };
  let { error: upsertErr } = await getSupabase()
    .from("bespoke_orders")
    .upsert({ ...orderRow, ...paymentPatch, ...flowPatch }, { onConflict: "stripe_session_id" });
  if (upsertErr && /flow_version|preview_consent/.test(upsertErr.message ?? "")) {
    console.error("[payments-webhook:bespoke] flow columns missing, saving order without them", upsertErr.message);
    ({ error: upsertErr } = await getSupabase()
      .from("bespoke_orders")
      .upsert({ ...orderRow, ...paymentPatch }, { onConflict: "stripe_session_id" }));
  }
  if (upsertErr && /payment_plan|total_cents|deposit_cents|balance_cents/.test(upsertErr.message ?? "")) {
    // Payment columns missing (migration not applied yet): never lose the order.
    console.error("[payments-webhook:bespoke] payment columns missing, saving order without them", upsertErr.message);
    ({ error: upsertErr } = await getSupabase()
      .from("bespoke_orders")
      .upsert(orderRow, { onConflict: "stripe_session_id" }));
  }
  if (upsertErr) {
    console.error("[payments-webhook:bespoke] upsert failed", upsertErr);
  }

  // The case number: one per order, drawn once. `assign_bespoke_case` only
  // touches the counter when the order has no number yet, so a replayed Stripe
  // event returns the same case and burns nothing.
  let orderId: string | null = null;
  let caseNo: string | null = null;
  let bookingUrl: string | null = null;
  try {
    const db = getSupabase();
    const { data: paidOrder } = await db
      .from("bespoke_orders")
      .select("id")
      .eq("stripe_session_id", session.id)
      .maybeSingle();
    orderId = ((paidOrder as { id?: string } | null)?.id) ?? null;
    if (orderId) {
      const { data: assigned, error: caseErr } = await db.rpc("assign_bespoke_case", {
        p_order_id: orderId,
      });
      if (caseErr) console.error("[payments-webhook:bespoke] case assign failed", caseErr);
      caseNo =
        (Array.isArray(assigned) ? (assigned[0] as { case_no?: string } | undefined) : null)
          ?.case_no ?? null;
      if (caseNo) {
        bookingUrl = buildInterviewBookingUrl({ caseNo, name: customerName, email });
      }
      await ensurePaidStage(db as any, orderId, { stripe_session_id: session.id, environment: env });
    }
  } catch (e) {
    console.error("[payments-webhook:bespoke] case number failed", e);
  }

  // Bespoke buyers get their own onboarding sequence — never the $1 group.
  if (env !== "sandbox") {
    try {
      await tagMailerLiteBespokePaid({
        email,
        name: customerName ?? "",
        country: addr.country ?? "",
        sessionId: session.id,
        orderId,
        caseNo,
        bookingUrl,
        lensTint: meta.lens_type?.match(/(?:^| - | · )([^()]+ \((?:PH|SUN)-[A-Z0-9]+\))$/)?.[1]?.trim() ?? "",
        summary: [
          meta.frame_name ?? (meta.frame ? `Woolet Bespoke — ${meta.frame}` : "Woolet Bespoke"),
          `${meta.front ?? "—"}, ${meta.finish ?? "—"} finish`,
          `${meta.lens_type ?? "—"} lenses${
            meta.reading_strength
              ? ` · ${meta.reading_strength === "confirm_later" ? "strength to confirm" : meta.reading_strength}`
              : ""
          }`,
          `Temple ${meta.temple_length ?? "—"}`,
          `Engraving: ${meta.engraving || "none"}`,
        ].join(" · "),
      });
    } catch (e) {
      console.error("[payments-webhook:bespoke] mailerlite tag failed", e);
    }
  }



  // A photo taken in the configurator before paying belongs to this order now.
  const scanRef = UUID_RE.test(meta.scan_session_ref ?? "") ? meta.scan_session_ref : null;
  if (scanRef) {
    try {
      const db = getSupabase();
      const { data: order } = await db
        .from("bespoke_orders")
        .select("id")
        .eq("stripe_session_id", session.id)
        .maybeSingle();
      if (order) {
        await db
          .from("bespoke_order_photos")
          .update({ order_id: order.id, status: "submitted" })
          .eq("session_ref", scanRef)
          .is("order_id", null)
          .eq("status", "pre_order");
      }
    } catch (e) {
      console.error("[payments-webhook:bespoke] photo attach failed", e);
    }
  }

  // Production visualisation of exactly what was bought — rendered from the
  // order's own specification and stored privately for the workshop PDF.
  try {
    const db = getSupabase();
    const { data: order } = await db
      .from("bespoke_orders")
      .select("id, frame_name, front_code, temple_code, finish_id, lens_type, lens_tint_code, ai_preview_path, ai_preview_url")
      .eq("stripe_session_id", session.id)
      .maybeSingle();
    // A hosted render from the shared cache already shows this exact set;
    // only generate when the buyer never had one (saves an AI call).
    const hosted = /^https:\/\//.test(String((order as any)?.ai_preview_url ?? ""));
    if (order && !hosted && !(order as any).ai_preview_path) {
      await generateOrderPreview(db as any, order as any);
    }
  } catch (e) {
    console.error("[payments-webhook:bespoke] preview render failed", e);
  }

  const templateData = {
    customerName: customerName ?? "",
    customerEmail: email,
    frameName: meta.frame_name ?? (meta.frame ? `Woolet Bespoke — ${meta.frame}` : "Woolet Bespoke"),
    frontCode: meta.front ?? "",
    templeCode: meta.temple ?? "",
    finishName: meta.finish ?? "",
    lensName: `${meta.lens_type ?? ""}${
      meta.reading_strength
        ? ` · ${meta.reading_strength === "confirm_later" ? "strength to confirm" : meta.reading_strength}`
        : ""
    }`,
    engravingText: meta.engraving || "",
    // Admin email prints this line as "Total paid".
    amountFormatted: paymentPlan === "deposit"
      ? `${amountFormatted} deposit (order total ${formatUsdCents(totalCents)}, balance ${formatUsdCents(balanceCents)} ${flowTwo ? "when the visualization is accepted" : "after 3D model approval"})`
      : amountFormatted,
    paymentPlan,
    depositFormatted: formatUsdCents(amountCents),
    balanceFormatted: formatUsdCents(balanceCents),
    totalFormatted: formatUsdCents(totalCents),
    balanceWindowDays: flowTwo ? PREVIEW_WINDOW_DAYS : BALANCE_WINDOW_DAYS,
    flowVersion: flowTwo ? 2 : 1,
    maxCorrections: MAX_MODEL_CORRECTIONS,
    orderRef: session.id,
    paymentIntentId: session.payment_intent ?? "",
    environment: env,
    measurementsUrl,
    // Prefilled from Stripe; the buyer confirms it on the measurements page.
    shippingAddress: formatShipLine([
      shippingPatch.shipping_name,
      shippingPatch.shipping_line1,
      shippingPatch.shipping_line2,
      [shippingPatch.shipping_postal_code, shippingPatch.shipping_city].filter(Boolean).join(" "),
      shippingPatch.shipping_state,
      shippingPatch.shipping_country,
    ]),
    dutyNote: importDutyNote(shippingPatch.shipping_country),
    adminOrderUrl: session.payment_intent
      ? `https://dashboard.stripe.com/${env === "sandbox" ? "test/" : ""}payments/${session.payment_intent}`
      : "",
  };

  const invoke = async (templateName: string, recipient?: string) => {
    try {
      await sendTemplateEmailAndLog(templateName, recipient, {
        idempotencyKey: `${templateName}-${session.id}`,
        templateData,
      });
    } catch (e) {
      console.error(`[payments-webhook:bespoke] send ${templateName} failed`, e);
    }
  };


  await Promise.all([
    invoke("bespoke-purchase-customer", email),
    invoke("bespoke-purchase-admin"),
  ]);
}

/**
 * Balance of a deposit-plan Bespoke order: the buyer approved the 3D model by
 * paying. Idempotent - a replayed Stripe event changes nothing and sends nothing.
 */
async function handleBespokeBalanceCompleted(session: any, env: StripeEnv): Promise<boolean> {
  const meta = (session?.metadata ?? {}) as Record<string, string>;
  const orderId = meta.order_id ?? "";
  if (!UUID_RE.test(orderId)) {
    console.error("[payments-webhook:bespoke-balance] session without order_id", session?.id);
    return false;
  }
  const db = getSupabase();
  const { data: order, error } = await db
    .from("bespoke_orders")
    .select("id, stripe_session_id, customer_email, customer_name, frame_name, case_no, total_cents, deposit_cents, balance_paid_at, flow_version, metadata, shipping_phone")
    .eq("id", orderId)
    .maybeSingle();
  if (error || !order) {
    console.error("[payments-webhook:bespoke-balance] order not found", orderId, error?.message);
    return false;
  }
  const o = order as Record<string, any>;
  if (o.balance_paid_at) return false; // replay

  const payment = await balancePaymentDetails(session, o.metadata ?? {}, (id) =>
    createStripeClient(env).checkout.sessions.retrieve(id, { expand: ["discounts.promotion_code"] }),
  );
  if (!payment) return false;
  const paidCents = payment.balance_paid_cents;
  const { error: upErr } = await db
    .from("bespoke_orders")
    .update({
      balance_paid_at: new Date().toISOString(),
      ...payment,
      balance_session_id: session.id,
      balance_payment_intent_id: session.payment_intent ?? null,
      balance_expired_at: null,
      // Fill a missing courier phone from the balance checkout; never
      // overwrite one the customer already confirmed.
      ...(!String(o.shipping_phone ?? "").trim() && session?.customer_details?.phone
        ? { shipping_phone: String(session.customer_details.phone).slice(0, 40) }
        : {}),
    })
    .eq("id", orderId)
    .is("balance_paid_at", null);
  if (upErr) {
    console.error("[payments-webhook:bespoke-balance] update failed", upErr);
    return false;
  }
  const flowTwo = Number(o.flow_version ?? 1) === 2;
  // Paying approves the model, so nothing stays open against it.
  await db
    .from("bespoke_model_revisions")
    .update({ resolved_at: new Date().toISOString() })
    .eq("order_id", orderId)
    .is("resolved_at", null);

  const ref = o.case_no || `WLT-${String(o.id).slice(0, 8).toUpperCase()}`;
  const email: string = session?.customer_details?.email || session?.customer_email || o.customer_email;
  const send = async (templateName: string, recipient: string | undefined, templateData: Record<string, unknown>) => {
    try {
      await sendTemplateEmailAndLog(templateName, recipient, {
        idempotencyKey: `${templateName}-${session.id}`,
        templateData,
      });
    } catch (e) {
      console.error(`[payments-webhook:bespoke-balance] send ${templateName} failed`, e);
    }
  };
  await Promise.all([
    send("bespoke-balance-notice", email, flowTwo
      ? {
          subject: `Balance received - the workshop draws your 3D model next (${ref})`,
          preview: "Your visualization is accepted. Your 3D model is next.",
          heading: `Thank you${o.customer_name ? `, ${String(o.customer_name).split(" ")[0]}` : ""}. Your visualization is accepted.`,
          paragraphs: [
            "We received the balance for your Woolet Bespoke order. The workshop in Greece draws your 3D model now.",
            `We email it to you for approval. You can ask for up to ${MAX_MODEL_CORRECTIONS} corrections. Once you approve it your frame is hand made in the EU - a 2-week build, then free worldwide shipping.`,
          ],
          rows: [
            { label: "Order", value: ref },
            { label: "Frame", value: o.frame_name ?? "Woolet Bespoke" },
            { label: "Deposit paid", value: formatUsdCents(o.deposit_cents) },
            { label: "Balance paid", value: formatUsdCents(paidCents) },
            { label: "Order total", value: formatUsdCents(o.total_cents ?? (o.deposit_cents ?? 0) + paidCents) },
          ],
        }
      : {
      subject: `Balance received - your Woolet Bespoke frame goes into production (${ref})`,
      preview: "Your 3D model is approved. Your frame is hand made next.",
      heading: `Thank you${o.customer_name ? `, ${String(o.customer_name).split(" ")[0]}` : ""}. Your model is approved.`,
      paragraphs: [
        "We received the balance for your Woolet Bespoke order. Your approved 3D model goes to the workshop now.",
        "Your frame is hand made in the EU - a 2-week build, then free worldwide shipping. We email you the tracking number the day it ships.",
      ],
      rows: [
        { label: "Order", value: ref },
        { label: "Frame", value: o.frame_name ?? "Woolet Bespoke" },
        { label: "Deposit paid", value: formatUsdCents(o.deposit_cents) },
        { label: "Balance paid", value: formatUsdCents(paidCents) },
        { label: "Order total", value: formatUsdCents(o.total_cents ?? (o.deposit_cents ?? 0) + paidCents) },
      ],
    }),
    send("bespoke-support-alert", undefined, {
      heading: `Balance paid - ${ref} - ${formatUsdCents(paidCents)}`,
      lines: [
        `${o.customer_name ?? ""} <${email}>`,
        flowTwo
          ? `${o.frame_name ?? "Woolet Bespoke"} - visualization accepted. Send the brief to the workshop: the 3D model is next.`
          : `${o.frame_name ?? "Woolet Bespoke"} - model approved, ready for production.`,
        session.payment_intent
          ? `https://dashboard.stripe.com/${env === "sandbox" ? "test/" : ""}payments/${session.payment_intent}`
          : "",
        "https://woolet.co/en/admin/bespoke",
      ].filter(Boolean),
    }),
  ]);
  return true;
}

/**
 * Works out which MailerLite email (or other channel) drove the payment, and
 * restores the original attribution metadata for Stripe-recovered sessions.
 */
async function resolvePaidSource(
  session: any,
  stripe: any,
): Promise<{ paidSource: string; metadata: Record<string, string>; recoveredFrom?: string }> {
  const meta = { ...((session?.metadata ?? {}) as Record<string, string>) };
  const recoveredFrom: string | undefined = session?.recovered_from || undefined;

  if (recoveredFrom) {
    let originalMeta: Record<string, string> = {};
    try {
      const original = await stripe.checkout.sessions.retrieve(recoveredFrom);
      originalMeta = (original?.metadata ?? {}) as Record<string, string>;
    } catch (e) {
      console.error("[payments-webhook] recovered session lookup failed", recoveredFrom, e);
    }
    // New session wins on conflicts, original fills the gaps.
    const merged = { ...originalMeta, ...meta };
    const originalTouch = originalMeta.touch_source || meta.touch_source || "";
    const paidSource = originalTouch.startsWith("ml-")
      ? `${originalTouch}+recovery`
      : "ml-recovery";
    return { paidSource, metadata: merged, recoveredFrom };
  }

  if (typeof meta.touch_source === "string" && meta.touch_source.startsWith("ml-")) {
    return { paidSource: meta.touch_source, metadata: meta };
  }

  if (session?.payment_link) {
    const rawRef: string = session?.client_reference_id || "";
    const { base: ref, gaClientId, gaSessionId } = parseGaClientReference(rawRef);
    // Payment Links carry no metadata; site links put the visitor's GA ids in
    // client_reference_id ("<base>__ga_<cidA>_<cidB>[_<sid>]", fix pack 20.10.2026).
    const withGa: Record<string, string> = { ...meta };
    if (gaClientId && !withGa.ga_client_id) {
      withGa.ga_client_id = gaClientId;
      withGa.ga_cid_src = "client_reference_id";
      if (gaSessionId && !withGa.ga_session_id) withGa.ga_session_id = gaSessionId;
    }
    const paidSource = ref.startsWith("ml-") ? ref : ref ? `payment_link/${ref}` : "payment_link";
    return { paidSource, metadata: withGa };
  }

  // Last-touch fields take precedence; older checkout UTM fields remain the
  // fallback for payments created before last-touch capture was added.
  const clickId = meta.lt_gclid || meta.lt_gbraid || meta.lt_wbraid;
  const source = meta.lt_utm_source || meta.utm_source || (clickId ? "google" : "direct");
  const medium = meta.lt_utm_medium || meta.utm_medium || (!meta.lt_utm_source && !meta.utm_source && clickId ? "cpc" : "");
  const campaign = meta.lt_utm_campaign || meta.utm_campaign || (!meta.lt_utm_source && !meta.utm_source && clickId ? "(gclid)" : "");
  return { paidSource: [source, medium, campaign].filter(Boolean).join("/"), metadata: meta };
}

// OpenAI (ChatGPT Ads) Conversions API — server duplicates of browser events;
// same id (Stripe session id) deduplicates. Consent flag comes from the browser.
function openAiUserFromSession(session: any) {
  const meta = (session?.metadata ?? {}) as Record<string, string>;
  const cd = session?.customer_details ?? {};
  return {
    email: cd.email || session?.customer_email || meta.email,
    phone: cd.phone,
    country: cd.address?.country,
    externalId: meta.wlt_visitor_id,
    obref: meta.openai_obref,
    ip: meta.openai_client_ip || meta.meta_client_ip_address,
    userAgent: meta.openai_client_ua || meta.meta_client_user_agent,
  };
}

async function sendOpenAiOrderCreated(session: any) {
  if (session?.payment_status === "unpaid") return;
  const meta = (session?.metadata ?? {}) as Record<string, string>;
  const amount = session.amount_total ?? 0;
  const currency = String(session.currency ?? "usd").toUpperCase();
  await sendOpenAiEvent({
    id: session.id,
    type: "order_created",
    sourceUrl: meta.openai_source_url || meta.meta_event_source_url || "https://woolet.co/en/bespoke/checkout",
    oppref: meta.openai_oppref,
    data: {
      type: "contents",
      amount,
      currency,
      contents: [{ id: "bespoke", name: "Woolet Bespoke", content_type: "product", quantity: 1, amount, currency }],
    },
    user: openAiUserFromSession(session),
    consent: parseConsentFlag(meta.openai_consent),
    source: "payments-webhook",
    requestSummary: { stripe_session_id: session.id, amount_total: amount, currency },
  });
}

async function sendOpenAiReservation(session: any) {
  if (session?.payment_status === "unpaid") return;
  const meta = (session?.metadata ?? {}) as Record<string, string>;
  await sendOpenAiEvent({
    id: session.id,
    type: "custom",
    customEventName: "reservation_1usd",
    sourceUrl: meta.openai_source_url || meta.meta_event_source_url || "https://woolet.co/en/lp/kickstarter",
    oppref: meta.openai_oppref,
    data: { type: "custom" },
    user: openAiUserFromSession(session),
    consent: parseConsentFlag(meta.openai_consent),
    source: "payments-webhook",
    requestSummary: { stripe_session_id: session.id },
  });
}

async function handleCheckoutCompleted(session: any, env: StripeEnv) {
  const flow = session?.metadata?.flow;
  // Test-mode payments (preview site) must never reach the ad platforms: a test
  // Purchase would count as a real sale in Meta and OpenAI Ads.
  const adsLive = env === "live";
  if (flow === "founder_edition") {
    let paidSource = "direct";
    try {
      const resolved = await resolvePaidSource(session, createStripeClient(env));
      paidSource = resolved.paidSource;
      session.metadata = { ...resolved.metadata, paid_source: paidSource };
    } catch (e) {
      console.error("[payments-webhook] founder attribution failed", e);
    }
    await handleFounderEditionCompleted(session, env, paidSource);
    if (adsLive) await fireMetaPurchase(session);
    await fireGa4Conversion(session, env, "founder", paidSource);
    return;
  }
  if (flow === "bespoke_balance") {
    // Ads optimise on the deposit (Meta Purchase above); the balance is tracked
    // as its own event so the full order value is still visible.
    const fresh = await handleBespokeBalanceCompleted(session, env);
    if (!fresh) return;
    if (adsLive) await fireMetaPurchase(session, "BespokeBalancePaid");
    if (env === "live") {
      try {
        await fireGa4Conversion(session, env, "bespoke_balance", session?.metadata?.paid_source || "bespoke_balance");
      } catch (e) {
        console.error("[ga4] bespoke balance failed", e);
      }
    }
    return;
  }
  if (flow === "bespoke") {
    await handleBespokeCheckoutCompleted(session, env);
    if (adsLive) await fireMetaPurchase(session);
    if (adsLive) await sendOpenAiOrderCreated(session);
    if (env === "live") {
      try {
        const { paidSource, metadata } = await resolvePaidSource(session, createStripeClient(env));
        await fireGa4Conversion({ ...session, metadata }, env, "bespoke", paidSource);
      } catch (e) {
        console.error("[ga4] bespoke attribution failed", e);
      }
    }
    return;
  }

  const email: string | undefined =
    session?.customer_details?.email ||
    session?.customer_email ||
    session?.metadata?.email;
  const recommendedSku = session?.metadata?.recommended_sku || null;

  if (!email) {
    console.error("[payments-webhook] checkout.session.completed without email", session?.id);
    return;
  }

  const stripe = createStripeClient(env);
  const { paidSource, metadata: resolvedMeta, recoveredFrom } = await resolvePaidSource(
    session,
    stripe,
  );
  console.log(`[payments-webhook] paid_source=${paidSource} session=${session.id}`);
  const storedMetadata: Record<string, string> = {
    ...resolvedMeta,
    paid_source: paidSource,
    ...(recoveredFrom ? { recovered_from: recoveredFrom } : {}),
  };
  // Keep the Purchase CAPI event on the restored attribution too.
  session.metadata = storedMetadata;

  const { error } = await getSupabase()
    .from("founding_members")
    .upsert(
      {
        email,
        recommended_sku: recommendedSku,
        stripe_session_id: session.id,
        stripe_payment_intent_id: session.payment_intent ?? null,
        amount_cents: session.amount_total ?? 100,
        currency: (session.currency ?? "usd").toLowerCase(),
        environment: env,
        metadata: storedMetadata,
      },
      { onConflict: "stripe_session_id" },
    );

  if (error) {
    console.error("[payments-webhook] insert failed", error);
    throw error;
  }

  await saveReservationAttribution(session, email, resolvedMeta, env);
  const reservationMarket = String(session?.currency ?? "").toLowerCase() === "eur" ? "de" : undefined;
  await tagMailerLiteFoundingMember(email, session.id, recommendedSku ?? undefined, paidSource, resolvedMeta, reservationMarket);

  try {
    const amountCents = session.amount_total ?? 100;
    const currency = (session.currency ?? "usd").toUpperCase();
    const amountFormatted = `${currency === "USD" ? "$" : ""}${(amountCents / 100).toFixed(2)}${
      currency === "USD" ? "" : ` ${currency}`
    }`;
    // German payers get the German MailerLite email instead of this English one.
    if (reservationMarket !== "de") await sendTemplateEmailAndLog("vip-reservation-paid", email, {
      idempotencyKey: `vip-reservation-paid-${session.id}`,
      templateData: {
        vipUrl: "https://woolet.co/en/lp/kickstarter/vip-confirmed?paid=1",
        amountFormatted,
        orderRef: session.id,
      },
    });
  } catch (e) {
    console.error("[payments-webhook] vip-reservation-paid send failed", e);
  }

  if (adsLive) await fireMetaPurchase(session);
  if (adsLive) await sendOpenAiReservation(session);
  await fireGa4Conversion(session, env, "reservation", paidSource);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const rawEnv = new URL(req.url).searchParams.get("env");
  if (rawEnv !== "sandbox" && rawEnv !== "live") {
    console.error("[payments-webhook] invalid env query param:", rawEnv);
    return new Response(JSON.stringify({ received: true, ignored: "invalid env" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  const env: StripeEnv = rawEnv;

  // 1. Signature verification — the only failure mode that returns 400.
  let event: { id?: string; type: string; data: { object: any } };
  try {
    event = await verifyWebhook(req, env) as typeof event;
  } catch (e) {
    console.error("[payments-webhook] signature verification failed", e);
    return new Response("Webhook signature verification failed", { status: 400 });
  }

  const ok = (body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  // 2. Idempotency — a replayed event id is acknowledged without processing.
  const eventId = event.id;
  if (eventId) {
    const { error: dedupeErr } = await getSupabase()
      .from("stripe_events")
      .insert({ event_id: eventId, event_type: event.type, environment: env });
    if (dedupeErr) {
      if (dedupeErr.code === "23505") {
        console.log("[payments-webhook] duplicate event ignored:", eventId);
        return ok({ received: true, duplicate: true });
      }
      console.error("[payments-webhook] stripe_events insert failed", dedupeErr);
    }
  }

  // 3. Processing never yields a non-200 after a valid signature.
  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object, env);
        break;
      case "checkout.session.expired":
        await handleCheckoutExpired(event.data.object);
        break;
      case "payment_intent.payment_failed":
        await handlePaymentFailed(event.data.object);
        break;
      default:
        console.log("[payments-webhook] unhandled event:", event.type);
    }
    return ok({ received: true });
  } catch (e) {
    console.error("[payments-webhook] handler error", e);
    // Allow a manual replay of this event to be processed again.
    if (eventId) {
      await getSupabase().from("stripe_events").delete().eq("event_id", eventId);
    }
    return ok({ received: true, handled: false });
  }
});
