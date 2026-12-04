import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { DE_PRICING, formatDePrice } from "@/content/de/pricing";
import { bespokeCtaActive, bespokeCtaShort, bespokePath } from "@/config/kickstarter";
import { pushGtmEvent } from "@/lib/gtm";

export default function DeMobileReservationBar() {
  const [pastHero, setPastHero] = useState(false);
  const [reservationVisible, setReservationVisible] = useState(true);
  const [cookieOpen, setCookieOpen] = useState(false);

  useEffect(() => {
    const heroCta = document.querySelector<HTMLElement>("[data-de-hero-reservation]");
    if (!heroCta) return;

    const update = () => {
      const rect = heroCta.getBoundingClientRect();
      setPastHero(rect.bottom < 0);
      setReservationVisible(rect.top < window.innerHeight && rect.bottom > 0);
      setCookieOpen(Boolean(document.querySelector("[data-woolet-cookie-banner]")));
    };
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  const visible = pastHero && !reservationVisible && !cookieOpen;
  // 04.12.2026: 1 € reservation closed - the bar sends German visitors to Bespoke.
  const bespoke = bespokeCtaActive();

  return (
    <aside
      aria-hidden={!visible}
      className={`sticky-mobile-cta fixed inset-x-0 bottom-0 z-[90] flex min-h-[72px] items-center justify-between gap-3 border-t border-primary/30 bg-background px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] transition-transform duration-300 md:hidden ${visible ? "translate-y-0" : "pointer-events-none translate-y-full"}`}
    >
      <span className="max-w-[55%] font-body text-[12px] leading-4 text-cream-dim">
        {bespoke ? "Auf deine Breite gefertigt - du siehst sie vor der Fertigung" : <>{formatDePrice(DE_PRICING.founderPriceEur)} statt {formatDePrice(DE_PRICING.regularPriceEur)} - mit Founder Box</>}
      </span>
      {bespoke ? (
        <Link
          to={bespokePath("de")}
          onClick={() => pushGtmEvent("bespoke_cta_click", { slot: "de_mobile_bar", market: "de" })}
          className="flex h-10 shrink-0 items-center rounded-sm bg-primary px-4 font-body text-[12px] font-semibold uppercase tracking-[0.16em] text-primary-foreground no-underline"
        >
          {bespokeCtaShort("de")}
        </Link>
      ) : (
      <button
        type="button"
        onClick={() => {
          const hero = document.querySelector<HTMLElement>("[data-de-hero-reservation]");
          hero?.scrollIntoView({ behavior: "smooth", block: "center" });
          window.setTimeout(() => hero?.querySelector<HTMLInputElement>("input[type=email]")?.focus({ preventScroll: true }), 500);
        }}
        className="h-10 shrink-0 rounded-sm bg-primary px-4 font-body text-[12px] font-semibold uppercase tracking-[0.16em] text-primary-foreground"
      >
        Preis sichern
      </button>
      )}
    </aside>
  );
}