import { useEffect } from "react";
import { bespokePath, isKickstarterEnded, kickstarterLiveHref } from "@/config/kickstarter";
import { pushGtmEvent } from "@/lib/gtm";

/**
 * Replaces a closed $1 reservation surface. While the campaign was live it sent the
 * visitor to Kickstarter; after it (decision 04.12.2026) closed surfaces go to Bespoke,
 * which starts with a deposit. The query string (utm_*, fbclid, gclid) is kept so ad
 * and email attribution survive the hop.
 */
export default function KickstarterLiveRedirect({ refTag, slot, lang = "en" }: { refTag: string; slot: string; lang?: string }) {
  const ended = isKickstarterEnded();
  const search = typeof window !== "undefined" ? window.location.search : "";
  const href = ended ? `${bespokePath(lang)}${search}` : kickstarterLiveHref(refTag, slot);
  const de = lang === "de";
  useEffect(() => {
    pushGtmEvent("kickstarter_live_redirect", { slot });
    window.location.replace(href);
  }, [href, slot]);

  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        padding: 24,
        textAlign: "center",
        background: "#0f0f0f",
        color: "#EDE9DE",
        fontFamily: "Barlow, sans-serif",
      }}
    >
      <p style={{ margin: 0, fontSize: 18, maxWidth: 520, lineHeight: 1.5 }}>
        {ended
          ? de
            ? "Die Founder Edition ist geschlossen. Woolet Bespoke ist offen - auf deine Breite gefertigt, Start mit 49 $ Anzahlung."
            : "The Founder Edition is closed. Woolet Bespoke is open - cut to your exact width, start with a $49 deposit."
          : "Woolet is live on Kickstarter."}
      </p>
      <a href={href} style={{ color: "#CAA449", textDecoration: "underline", textUnderlineOffset: 4 }}>
        {ended ? (de ? "Brille gestalten" : "Design your frame") : "Go to the campaign"}
      </a>
    </main>
  );
}
