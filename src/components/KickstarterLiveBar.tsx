import { Link, useLocation } from "react-router-dom";
import { bespokeBarLabel, bespokeCtaActive, bespokePath, founderSignupPath, founderBarLabel, founderCtaActive, isKickstarterLive, kickstarterLiveHref } from "@/config/kickstarter";
import { pushGtmEvent } from "@/lib/gtm";
import { KS_FUNDED, ksFundedLabel } from "@/components/KickstarterFundedBadge";

/** Live-campaign label per language; anything not listed falls back to English. */
export const ksLiveLabel = (lang: string): string => {
  if (KS_FUNDED) {
    const cta = lang === "pl" ? "wesprzyj teraz" : lang === "de" ? "jetzt unterstützen" : "back it now";
    return `✓ ${ksFundedLabel(lang)} - Kickstarter - ${cta}`;
  }
  return lang === "pl" ? "Jesteśmy na Kickstarterze - wesprzyj teraz" : "We're live on Kickstarter - back it now";
};

/** Short button label (fits one line on a phone). */
export const ksLiveCta = (lang: string): string =>
  lang === "pl" ? "Wesprzyj na Kickstarterze" : "Back us on Kickstarter";

/**
 * Site-wide bar shown once the campaign is live: one click sends the visitor
 * straight to the Kickstarter page (custom referral tag + placement in UTMs).
 */
export default function KickstarterLiveBar() {
  const { pathname } = useLocation();
  // Hidden in the Bespoke funnel: the Founder Edition bar pulled buyers out of the configurator.
  if (!isKickstarterLive() || pathname.includes("/admin") || pathname.includes("/bespoke")) return null;
  const lang = pathname.split("/")[1] || "en";
  const href = kickstarterLiveHref("topbar", "live_bar");
  const barStyle = {
    background: "#CAA449",
    color: "#080807",
    fontFamily: "Barlow, sans-serif",
    fontWeight: 600,
    fontSize: "0.74rem",
    letterSpacing: "0.18em",
    padding: "11px 16px",
    position: "relative" as const,
    zIndex: 60,
  };

  // While the $1 reservation is open the bar sells the Founder Edition via the signup LP.
  if (founderCtaActive()) {
    return (
      <Link
        to={founderSignupPath(lang)}
        data-ks-live-bar=""
        onClick={(e) => {
          pushGtmEvent("founder_cta_click", { slot: "live_bar", path: pathname });
          // Already on the signup LP: go to the email field instead of a dead self-link.
          if (pathname.replace(/\/$/, "") === founderSignupPath(lang)) {
            const input = document.getElementById("vip-email-hero");
            if (input) {
              e.preventDefault();
              input.scrollIntoView({ block: "center", behavior: "smooth" });
              window.setTimeout(() => input.focus({ preventScroll: true }), 350);
            }
          }
        }}
        className="block w-full text-center no-underline uppercase"
        style={barStyle}
      >
        {founderBarLabel(lang)} →
      </Link>
    );
  }

  // After the campaign, once the $1 reservation is closed: the bar sells Bespoke (deposit).
  if (bespokeCtaActive()) {
    return (
      <Link
        to={bespokePath(lang)}
        data-ks-live-bar=""
        onClick={() => pushGtmEvent("bespoke_cta_click", { slot: "live_bar", path: pathname })}
        className="block w-full text-center no-underline uppercase"
        style={barStyle}
      >
        {bespokeBarLabel(lang)} →
      </Link>
    );
  }

  return (
    <a
      href={href}
      data-ks-live-bar=""
      onClick={() => pushGtmEvent("kickstarter_live_click", { slot: "live_bar", path: pathname })}
      className="block w-full text-center no-underline uppercase"
      style={{
        background: "#CAA449",
        color: "#080807",
        fontFamily: "Barlow, sans-serif",
        fontWeight: 600,
        fontSize: "0.74rem",
        letterSpacing: "0.18em",
        padding: "11px 16px",
        position: "relative",
        zIndex: 60,
      }}
    >
      {ksLiveLabel(lang)} →
    </a>
  );
}
