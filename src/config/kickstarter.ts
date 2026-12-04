// Single source for the live Kickstarter prelaunch page. Never use a placeholder.
export const KICKSTARTER_URL =
  "https://www.kickstarter.com/projects/wooletco/woolet-finally-glasses-that-actually-fit-wider-faces";

/**
 * Public launch: Thu 29.10.2026 15:00 Warsaw (CET) = 10:00 ET = 14:00 UTC.
 * From this moment the $1 reservation is closed everywhere (client + create-checkout)
 * and signups go straight to the thank-you page with the campaign link.
 * Keep in sync with supabase/functions/create-checkout/index.ts.
 */
export const KICKSTARTER_LIVE_AT_MS = Date.UTC(2026, 9, 29, 14, 0, 0);

const PREVIEW_KEY = "wlt_ks_live_preview";

/**
 * True once the public campaign is live. QA before launch: open any page with
 * ?ks_live=1 (sticks for the tab session), ?ks_live=0 clears it.
 */
export const isKickstarterLive = (now: number = Date.now()): boolean => {
  if (typeof window !== "undefined") {
    try {
      const flag = new URLSearchParams(window.location.search).get("ks_live");
      if (flag === "1") sessionStorage.setItem(PREVIEW_KEY, "1");
      if (flag === "0") sessionStorage.removeItem(PREVIEW_KEY);
      if (sessionStorage.getItem(PREVIEW_KEY) === "1") return true;
    } catch {
      /* storage blocked - fall back to the clock */
    }
  }
  return now >= KICKSTARTER_LIVE_AT_MS;
};

/**
 * Kickstarter custom referral tag "Woolet" (dashboard -> Custom Referral Tags).
 * Only tags generated in the dashboard count under "Pledged via custom referrers";
 * any other ?ref value lands in "external referrers" with no breakdown.
 * The site placement goes to utm_term / utm_content instead.
 */
export const KICKSTARTER_SITE_REF = "4rxoly";

/**
 * Live campaign link: the "Woolet" custom referral tag + placement in UTMs.
 * After the campaign ends every remaining "go to Kickstarter" link lands on the
 * Founder signup page instead (decision 21.11.2026: no traffic to Kickstarter).
 */
export const kickstarterLiveHref = (placement: string, slot = placement) =>
  isKickstarterEnded()
    ? (isReservationOpen() ? "/en/lp/kickstarter" : bespokePath("en"))
    : `${KICKSTARTER_URL}?ref=${KICKSTARTER_SITE_REF}&utm_source=woolet_site&utm_medium=site&utm_campaign=ks_live&utm_term=${encodeURIComponent(placement)}&utm_content=${encodeURIComponent(slot)}`;

/**
 * Kickstarter deadline: the campaign actually closed 04.12.2026 04:00 UTC ("successfully funded"
 * email from Kickstarter, 04.12 04:00 UTC) - moved from 14:00 UTC on 04.12.2026.
 * Decision 21.11.2026: until this moment a paid $1 opens the secret Kickstarter reward;
 * from this moment nothing on the site sends people to Kickstarter - the Founder Edition
 * is ordered on woolet.co (/en/founders, Stripe, no account), ships right after the order.
 * Keep in sync with KICKSTARTER_END_AT_MS in supabase/functions/vip-waitlist-email and
 * supabase/functions/_shared/transactional-email-templates/vip-reservation-paid.tsx.
 * QA: ?ks_ended=1 previews the after-campaign state for the tab session, ?ks_ended=0 clears it.
 */
export const KICKSTARTER_END_AT_MS = Date.UTC(2026, 11, 4, 4, 0, 0);
const KS_ENDED_PREVIEW_KEY = "wlt_ks_ended_preview";

export const isKickstarterEnded = (now: number = Date.now()): boolean => {
  if (typeof window !== "undefined") {
    try {
      const flag = new URLSearchParams(window.location.search).get("ks_ended");
      if (flag === "1") sessionStorage.setItem(KS_ENDED_PREVIEW_KEY, "1");
      if (flag === "0") sessionStorage.removeItem(KS_ENDED_PREVIEW_KEY);
      if (sessionStorage.getItem(KS_ENDED_PREVIEW_KEY) === "1") return true;
    } catch {
      /* storage blocked - fall back to the clock */
    }
  }
  return now >= KICKSTARTER_END_AT_MS;
};

/** Where a Founder frame is ordered on woolet.co (Stripe, no account). */
export const founderOrderPath = (lang: string = "en"): string => (lang === "de" ? "/de/founders" : "/en/founders");

/**
 * $1 founder reservation, reopened 05.11.2026.
 * Decision 16.11.2026: it stays open until the Founder frames are sold out - it no longer
 * closes at the Kickstarter deadline.
 * Decision 04.12.2026: closed. Ads move to the Bespoke deposit; Founder frames stay only for
 * people who already paid $1 or hold a Founder link from email (see founderPageOpen). Set RESERVATION_SOLD_OUT to true (here and in
 * supabase/functions/create-checkout/index.ts) to close it.
 * QA: ?reserve_closed=1 previews the closed state for the tab session, ?reserve_closed=0 clears it.
 */
export const RESERVATION_SOLD_OUT = true;
const RESERVE_CLOSED_PREVIEW_KEY = "wlt_reserve_closed_preview";

export const isReservationOpen = (): boolean => {
  if (typeof window !== "undefined") {
    try {
      const flag = new URLSearchParams(window.location.search).get("reserve_closed");
      if (flag === "1") sessionStorage.setItem(RESERVE_CLOSED_PREVIEW_KEY, "1");
      if (flag === "0") sessionStorage.removeItem(RESERVE_CLOSED_PREVIEW_KEY);
      if (sessionStorage.getItem(RESERVE_CLOSED_PREVIEW_KEY) === "1") return false;
    } catch {
      /* storage blocked - fall back to the clock */
    }
  }
  return !RESERVATION_SOLD_OUT;
};

/** Founder Edition facts used in $1 copy. Update FOUNDER_LEFT when pledges come in. */
export const FOUNDER_EDITION = {
  model: "009 Black",
  bridgeMm: 24,
  price: 114,
  srp: 190,
  boxValue: 45,
  total: 30,
  left: 8,
  /** Kickstarter deadline (= KICKSTARTER_END_AT_MS). Kickstarter pledges ship right after it. */
  campaignEndLabel: "December 4",
} as const;

/**
 * Secret Kickstarter reward (Founder Edition), only for $1 reservations.
 * ref=5fn1u9 = Kickstarter custom tag "ML Founders 114" (dashboard-generated, so it counts).
 */
export const KICKSTARTER_FOUNDER_REF = "5fn1u9";
export const KICKSTARTER_FOUNDER_TOKEN = "6d3cff02";
export const kickstarterFounderHref = (placement: string) =>
  isKickstarterEnded()
    ? founderOrderPath("en")
    : `${KICKSTARTER_URL}?secret_reward_token=${KICKSTARTER_FOUNDER_TOKEN}&ref=${KICKSTARTER_FOUNDER_REF}&utm_source=woolet_site&utm_medium=site&utm_campaign=ks_founder&utm_term=${encodeURIComponent(placement)}`;

/**
 * Site CTAs while the $1 reservation is open (decision 05.11.2026): every main CTA
 * sends visitors to the signup LP (email -> $1 -> Founder Edition), not straight
 * to Kickstarter - pledges come from email + $1, not from direct traffic.
 * No UTMs on this internal link, so ad attribution (first/last touch) stays intact.
 */
export const FOUNDER_SIGNUP_PATH = "/en/lp/kickstarter";

/** German visitors stay on the German signup LP (1 € -> /de/founders, 109 €). */
export const founderSignupPath = (lang: string): string =>
  lang === "de" ? "/de/lp/kickstarter" : FOUNDER_SIGNUP_PATH;

export const founderCtaActive = (): boolean => isKickstarterLive() && isReservationOpen();

/** Short button label (fits one line on a phone). */
export const founderCtaShort = (_lang: string): string => `Founder Edition - $${FOUNDER_EDITION.price}`;

/** Long label for the hero button. */
export const founderCtaLong = (lang: string): string =>
  lang === "pl" ? "Odblokuj Founder Edition" : lang === "de" ? "Founder Edition freischalten" : "Unlock the Founder Edition";

/** Site-wide top bar text. */
export const founderBarLabel = (lang: string): string => {
  const F = FOUNDER_EDITION;
  if (lang === "pl") return `Founder Edition $${F.price} zamiast $${F.srp} - zostało ${F.left} z ${F.total}`;
  if (lang === "de") return "Founder Edition 109 € statt 179 € - Versand aus Polen (EU)";
  return `Founder Edition: $${F.price} instead of $${F.srp} - ${F.left} of ${F.total} left`;
};

/* -------------------------------------------------------------------------- */
/* After the campaign: Bespoke deposit (decision 04.12.2026)                   */
/* -------------------------------------------------------------------------- */

/**
 * Deposit shown in site-wide CTA labels. The amount actually charged comes from
 * the price table (/en/admin/bespoke -> Pricing -> Deposit); keep this in sync.
 */
export const BESPOKE_DEPOSIT_USD = 49;

/** Last moment the BESPOKE49 code is redeemable: 31.12.2026 23:59:59 Warsaw (CET). */
export const BESPOKE49_UNTIL_MS = Date.UTC(2026, 11, 31, 22, 59, 59);
export const isBespoke49Active = (now: number = Date.now()): boolean => now <= BESPOKE49_UNTIL_MS;

/** Where every former Founder / $1 entry point goes once the reservation is closed. */
export const bespokePath = (lang: string = "en"): string => (lang === "de" ? "/de/bespoke" : "/en/bespoke");

/** True after the campaign once the $1 reservation is closed: main CTAs sell Bespoke. */
export const bespokeCtaActive = (): boolean => isKickstarterEnded() && !isReservationOpen();

/** Short button label (fits one line on a phone). */
export const bespokeCtaShort = (lang: string): string =>
  lang === "pl" ? `Bespoke - start $${BESPOKE_DEPOSIT_USD}` : lang === "de" ? `Nach Maß - ab ${BESPOKE_DEPOSIT_USD} $` : `Bespoke - start with $${BESPOKE_DEPOSIT_USD}`;

/** Long label for hero buttons. */
export const bespokeCtaLong = (lang: string): string =>
  lang === "pl"
    ? `Zaprojektuj oprawkę - start od $${BESPOKE_DEPOSIT_USD}`
    : lang === "de"
      ? `Brille nach Maß - Start mit ${BESPOKE_DEPOSIT_USD} $ Anzahlung`
      : `Design your frame - start with $${BESPOKE_DEPOSIT_USD}`;

/** Site-wide top bar text. */
export const bespokeBarLabel = (lang: string): string =>
  lang === "pl"
    ? `Bespoke otwarte: oprawka na Twoją szerokość. Start od depozytu $${BESPOKE_DEPOSIT_USD}`
    : lang === "de"
      ? `Bespoke ist offen: auf deine Breite gefertigt. Start mit ${BESPOKE_DEPOSIT_USD} $ Anzahlung`
      : `Bespoke is open: cut to your exact width. Start with a $${BESPOKE_DEPOSIT_USD} deposit`;

const FOUNDER_EMAIL_ACCESS_KEY = "wlt_founder_email_access";

/**
 * /en/founders and /de/founders after the $1 reservation closed (04.12.2026): open on the
 * return from Stripe (?paid=1) and for anyone who came from a Woolet email (utm_medium=email:
 * the $1 confirmation and the Founders mailings). The access sticks for the tab session so
 * a reload keeps working. The stock cap in create-checkout still stops sales at the limit.
 */
export const founderPageOpen = (params: URLSearchParams): boolean => {
  if (isReservationOpen() || params.get("paid") === "1") return true;
  try {
    if (params.get("utm_medium") === "email") sessionStorage.setItem(FOUNDER_EMAIL_ACCESS_KEY, "1");
    return sessionStorage.getItem(FOUNDER_EMAIL_ACCESS_KEY) === "1";
  } catch {
    return params.get("utm_medium") === "email";
  }
};
