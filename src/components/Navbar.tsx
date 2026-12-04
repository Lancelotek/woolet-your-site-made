import { Link, useLocation, useParams } from "react-router-dom";
import wooletLogo from "@/assets/woolet-logo.svg";
import { SUPPORTED_LANGS, langNames, t, isValidLang, type Lang } from "@/lib/i18n";
import { hrefFor, keyForPath, hasLocalized, ROUTES } from "@/i18n/routeRegistry";
import { lazy, Suspense, useState, type MouseEvent } from "react";
import { pushGtmEvent } from "@/lib/gtm";
import { Menu, X, User } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import DeReservationCta from "@/components/de/DeReservationCta";
import { FOUNDER_SIGNUP_PATH, bespokeCtaActive, bespokeCtaShort, bespokePath, founderCtaActive, founderCtaShort, isKickstarterLive, kickstarterLiveHref } from "@/config/kickstarter";
import { ksLiveCta } from "@/components/KickstarterLiveBar";
const ResumeBuildBar = lazy(() => import("@/components/bespoke/ResumeBuildBar"));

const Navbar = () => {
  const { lang: paramLang } = useParams<{ lang: string }>();
  const location = useLocation();
  const pathLang = location.pathname.split("/")[1];
  const lang: Lang = paramLang && isValidLang(paramLang)
    ? paramLang
    : pathLang && isValidLang(pathLang)
      ? pathLang
      : "en";
  const currentKey = keyForPath(location.pathname);
  const [langOpen, setLangOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const { session } = useAuth();

  // Build a target URL per locale for the language switcher.
  // If the current page has a real translation in that locale, link to it.
  // Otherwise link to that locale's homepage (labelled as "site in <lang>"),
  // never a URL that would redirect.
  const switcherHref = (targetLang: Lang): string => {
    if (typeof window !== "undefined" && targetLang !== lang) {
      try {
        const remembered = window.localStorage.getItem(`woolet_last_${targetLang}_path`);
        if (remembered?.startsWith(`/${targetLang}`)) {
          const rememberedKey = keyForPath(remembered);
          const rememberedRoutes = rememberedKey
            ? ROUTES[rememberedKey] as Partial<Record<Lang, string>>
            : null;
          if (rememberedRoutes?.[lang] === location.pathname) return remembered;
        }
      } catch {
        // Storage can be unavailable in strict privacy modes.
      }
    }
    if (currentKey && hasLocalized(currentKey, targetLang)) {
      return (ROUTES[currentKey] as Partial<Record<Lang, string>>)[targetLang] ?? ROUTES.home[targetLang];
    }
    return ROUTES.home[targetLang];
  };
  // Clicking the nav item of the page you are already on used to do nothing
  // (Clarity: 8 dead clicks on "Bespoke" from /en/bespoke). Scroll to top instead.
  const isCurrent = (href: string) => location.pathname.replace(/\/$/, "") === href.replace(/\/$/, "");
  const sameSite = (href: string) => (e: MouseEvent) => {
    if (!isCurrent(href)) return;
    e.preventDefault();
    if (window.scrollY > 4) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    } else {
      // Already at the top of this page: a brief blink shows the tap registered.
      (e.currentTarget as HTMLElement).animate?.([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 450 });
    }
  };

  const switcherTitle = (targetLang: Lang): string =>
    currentKey && hasLocalized(currentKey, targetLang)
      ? `${langNames[targetLang]}`
      : `Woolet — site in ${langNames[targetLang]}`;

  const ksLive = isKickstarterLive();
  // After the campaign the same button sells Bespoke (deposit) instead of the Founder Edition.
  const bespokeCta = !founderCtaActive() && bespokeCtaActive();
  const founderCta = founderCtaActive() || bespokeCta;
  const mainCtaPath = bespokeCta ? bespokePath(lang) : FOUNDER_SIGNUP_PATH;
  const mainCtaLabel = bespokeCta ? bespokeCtaShort(lang) : founderCtaShort(lang);
  const mainCtaEvent = bespokeCta ? "bespoke_cta_click" : "founder_cta_click";
  const ksHref = kickstarterLiveHref("nav", "navbar");

  return (
    <>
      <nav
        className="sticky top-0 z-50 px-4 sm:px-5 md:px-12 py-4 sm:py-5 flex items-center justify-between bg-background/92 backdrop-blur-xl border-b border-border-sub animate-fade-down"
        style={{ borderBottomColor: "hsl(0 0% 100% / 0.055)" }}
      >
        <div className="flex items-center">
          <Link to={hrefFor("home", lang)} className="flex items-center no-underline" aria-label="Woolet home">
            <img
              src={wooletLogo}
              alt="Woolet logo mark — wide-fit eyewear brand"
              className="h-10 w-auto"
              width={40}
              height={40}
            />
          </Link>
        </div>

        {/* Desktop nav */}
        {/* Links carry padding cancelled by negative margin, so their tap areas cover the gaps. */}
        <div className="hidden md:flex items-center gap-5">
          <Link
            to={hrefFor("collection", lang)}
            aria-current={isCurrent(hrefFor("collection", lang)) ? "page" : undefined}
            className={`-mx-2.5 px-2.5 py-3 min-h-[44px] inline-flex items-center no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("collection", lang)) ? "text-primary" : "text-cream-dim"}`}
            style={{ fontSize: "0.72rem" }}
            onClick={(e) => {
              pushGtmEvent("nav_click", { nav_item: "collection", nav_lang: lang });
              sameSite(hrefFor("collection", lang))(e);
            }}
          >
            {t(lang, "nav.collection")}
          </Link>
          <Link
            to={hrefFor("fit", lang)}
            aria-current={isCurrent(hrefFor("fit", lang)) ? "page" : undefined}
            className={`-mx-2.5 px-2.5 py-3 min-h-[44px] inline-flex items-center no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("fit", lang)) ? "text-primary" : "text-cream-dim"}`}
            style={{ fontSize: "0.72rem" }}
            onClick={(e) => {
              pushGtmEvent("nav_click", { nav_item: "fit_quiz", nav_lang: lang });
              sameSite(hrefFor("fit", lang))(e);
            }}
          >
            {t(lang, "nav.fit_quiz")}
          </Link>
          <Link
            to={hrefFor("bespoke", lang)}
            aria-current={isCurrent(hrefFor("bespoke", lang)) ? "page" : undefined}
            className={`-mx-2.5 px-2.5 py-3 min-h-[44px] inline-flex items-center no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("bespoke", lang)) ? "text-primary" : "text-cream-dim"}`}
            style={{ fontSize: "0.72rem" }}
            onClick={(e) => {
              pushGtmEvent("nav_click", { nav_item: "bespoke", nav_lang: lang });
              sameSite(hrefFor("bespoke", lang))(e);
            }}
          >
            {t(lang, "nav.bespoke")}
          </Link>
          <div className="relative">
            <button
              onClick={() => setLangOpen(!langOpen)}
              aria-label={lang === "de" ? "Sprache wählen" : "Select language"}
              aria-expanded={langOpen}
              aria-haspopup="listbox"
              className="text-cream-dim uppercase tracking-[0.2em] bg-transparent cursor-pointer transition-colors hover:text-primary hover:border-primary/40"
              style={{
                fontSize: "0.72rem",
                border: "1px solid hsl(var(--border-sub))",
                borderRadius: "20px",
                padding: "4px 12px",
              }}
            >
              {lang.toUpperCase()}
            </button>
            {langOpen && (
              <div
                className="absolute right-0 top-full mt-1 bg-surface border flex flex-col min-w-[120px] z-50"
                role="listbox"
                aria-label="Languages"
                style={{ borderColor: "hsl(0 0% 100% / 0.055)", borderRadius: "4px" }}
              >
                {SUPPORTED_LANGS.map((l) => (
                  <Link
                    key={l}
                    to={switcherHref(l)}
                    role="option"
                    aria-selected={l === lang}
                    aria-current={l === lang ? "true" : undefined}
                    title={switcherTitle(l)}
                    onClick={() => {
                      setLangOpen(false);
                       try {
                         window.localStorage.setItem("woolet_lang", l);
                         window.localStorage.setItem(`woolet_last_${lang}_path`, location.pathname);
                       } catch {}
                      pushGtmEvent("lang_switch", { lang_from: lang, lang_to: l });
                    }}
                    className={`no-underline px-4 py-2.5 tracking-wider hover:bg-surface-2 transition-colors ${l === lang ? "text-primary" : "text-cream-dim hover:text-foreground"}`}
                    style={{ fontSize: "0.75rem" }}
                  >
                    {langNames[l]}
                  </Link>
                ))}
              </div>
            )}
          </div>
          {lang !== "de" && (
            <Link
              to={session ? hrefFor("account", lang) : hrefFor("accountSignIn", lang)}
              aria-label={session ? "Your account" : "Sign in"}
              className="text-cream-dim hover:text-primary transition-colors flex items-center"
              onClick={() => pushGtmEvent("nav_click", { nav_item: "account", nav_lang: lang, signed_in: !!session })}
            >
              <User size={15} strokeWidth={1.5} />
            </Link>
          )}
          {lang === "de" ? (
            <DeReservationCta source="header" variant="compact" />
          ) : founderCta ? (
            <Link
              to={mainCtaPath}
              className="no-underline uppercase tracking-[0.2em] bg-gold hover:bg-gold-light transition-colors"
              style={{ fontSize: "0.72rem", padding: "7px 14px", borderRadius: 2, color: "#080807", fontWeight: 600 }}
              onClick={() => pushGtmEvent(mainCtaEvent, { slot: "navbar", nav_lang: lang })}
            >
              {mainCtaLabel}
            </Link>
          ) : ksLive ? (
            <a
              href={ksHref}
              className="no-underline uppercase tracking-[0.2em] bg-gold hover:bg-gold-light transition-colors"
              style={{ fontSize: "0.72rem", padding: "7px 14px", borderRadius: 2, color: "#080807", fontWeight: 600 }}
              onClick={() => pushGtmEvent("kickstarter_live_click", { slot: "navbar", nav_lang: lang })}
            >
              {ksLiveCta(lang)}
            </a>
          ) : (
            <Link
              to={hrefFor("lp.kickstarter", lang)}
              className="text-primary no-underline uppercase tracking-[0.2em] border border-primary/40 hover:bg-primary/10 transition-colors"
              style={{ fontSize: "0.72rem", padding: "6px 12px", borderRadius: 2 }}
              onClick={() => pushGtmEvent("nav_click", { nav_item: "vip", nav_lang: lang })}
            >
              VIP — 40% off
            </Link>
          )}
          {/* Top "Scan your face" CTA hidden — primary CTA is now waitlist */}

        </div>

        {/* Mobile hamburger button */}
        <button
          className="md:hidden text-foreground bg-transparent border-none cursor-pointer p-1"
          onClick={() => setMenuOpen(!menuOpen)}
            aria-label={lang === "de" ? (menuOpen ? "Menü schließen" : "Menü öffnen") : (menuOpen ? "Close menu" : "Open menu")}
          aria-expanded={menuOpen}
          aria-controls="mobile-nav-menu"
        >
          {menuOpen ? <X size={22} aria-hidden="true" /> : <Menu size={22} aria-hidden="true" />}
        </button>
      </nav>
      <Suspense fallback={null}><ResumeBuildBar /></Suspense>

      {/* Mobile menu overlay */}
      {menuOpen && (
        <div
          id="mobile-nav-menu"
          className="fixed inset-0 z-40 md:hidden flex flex-col pt-[72px] bg-background/98 backdrop-blur-xl animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation"
        >
          <div className="flex flex-col py-8">
            <Link
              to={hrefFor("collection", lang)}
              aria-current={isCurrent(hrefFor("collection", lang)) ? "page" : undefined}
              className={`block w-full px-6 py-[18px] no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("collection", lang)) ? "text-primary" : "text-foreground"}`}
              style={{ fontSize: "0.75rem" }}
              onClick={(e) => {
                sameSite(hrefFor("collection", lang))(e);
                setMenuOpen(false);
                pushGtmEvent("nav_click", { nav_item: "collection", nav_lang: lang });
              }}
            >
              {t(lang, "nav.collection")}
            </Link>

            <Link
              to={hrefFor("fit", lang)}
              aria-current={isCurrent(hrefFor("fit", lang)) ? "page" : undefined}
              className={`block w-full px-6 py-[18px] no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("fit", lang)) ? "text-primary" : "text-foreground"}`}
              style={{ fontSize: "0.75rem" }}
              onClick={(e) => {
                sameSite(hrefFor("fit", lang))(e);
                setMenuOpen(false);
                pushGtmEvent("nav_click", { nav_item: "fit_quiz", nav_lang: lang });
              }}
            >
              {t(lang, "nav.fit_quiz")}
            </Link>

            <Link
              to={hrefFor("bespoke", lang)}
              aria-current={isCurrent(hrefFor("bespoke", lang)) ? "page" : undefined}
              className={`block w-full px-6 py-[18px] no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors ${isCurrent(hrefFor("bespoke", lang)) ? "text-primary" : "text-foreground"}`}
              style={{ fontSize: "0.75rem" }}
              onClick={(e) => {
                sameSite(hrefFor("bespoke", lang))(e);
                setMenuOpen(false);
                pushGtmEvent("nav_click", { nav_item: "bespoke", nav_lang: lang });
              }}
            >
              {t(lang, "nav.bespoke")}
            </Link>

            {lang !== "de" && (
              <Link
                to={session ? hrefFor("account", lang) : hrefFor("accountSignIn", lang)}
                className="block w-full px-6 py-[18px] text-foreground no-underline uppercase tracking-[0.2em] hover:text-primary transition-colors"
                style={{ fontSize: "0.75rem" }}
                onClick={() => {
                  setMenuOpen(false);
                  pushGtmEvent("nav_click", { nav_item: "account", nav_lang: lang, signed_in: !!session });
                }}
              >
                {session ? "Account" : "Sign in"}
              </Link>
            )}

            <div className="px-6">
              <div className="woolet-divider" />
            </div>


            <div className="flex flex-col gap-3 px-6">
              <span
                className="text-cream-dim uppercase tracking-[0.2em]"
                style={{ fontSize: "0.72rem" }}
              >
                {lang === "de" ? "Sprache" : "Language"}
              </span>
              <div className="flex flex-wrap gap-2">
                {SUPPORTED_LANGS.map((l) => (
                  <Link
                    key={l}
                    to={switcherHref(l)}
                    title={switcherTitle(l)}
                    onClick={() => {
                      setMenuOpen(false);
                      try {
                        window.localStorage.setItem("woolet_lang", l);
                        window.localStorage.setItem(`woolet_last_${lang}_path`, location.pathname);
                      } catch {}
                      pushGtmEvent("lang_switch", { lang_from: lang, lang_to: l });
                    }}
                    className={`no-underline uppercase tracking-[0.2em] px-3 py-2.5 min-h-[44px] inline-flex items-center border transition-colors ${
                      l === lang
                        ? "text-primary border-primary/40"
                        : "text-cream-dim border-border-sub hover:text-foreground hover:border-primary/20"
                    }`}
                    style={{ fontSize: "0.72rem", borderRadius: "20px" }}
                  >
                    {langNames[l]}
                  </Link>
                ))}
              </div>
            </div>

            <div className="px-6">
              <div className="woolet-divider" />
            </div>


            {lang === "de" ? (
              <div className="px-6 py-1">
                <DeReservationCta source="header" variant="compact" className="h-12 w-full rounded-sm font-body text-[12px] font-semibold uppercase tracking-[0.18em]" />
              </div>
            ) : founderCta ? (
              <Link
                to={mainCtaPath}
                className="block w-full px-6 py-1 no-underline"
                style={{ fontSize: "0.72rem" }}
                onClick={() => {
                  setMenuOpen(false);
                  pushGtmEvent(mainCtaEvent, { slot: "navbar_mobile", nav_lang: lang });
                }}
              >
                <span className="block py-3.5 text-center uppercase tracking-[0.2em] bg-gold" style={{ color: "#080807", fontWeight: 600 }}>
                  {mainCtaLabel}
                </span>
              </Link>
            ) : ksLive ? (
              <a
                href={ksHref}
                className="block w-full px-6 py-1 no-underline"
                style={{ fontSize: "0.72rem" }}
                onClick={() => {
                  setMenuOpen(false);
                  pushGtmEvent("kickstarter_live_click", { slot: "navbar_mobile", nav_lang: lang });
                }}
              >
                <span className="block py-3.5 text-center uppercase tracking-[0.2em] bg-gold" style={{ color: "#080807", fontWeight: 600 }}>
                  {ksLiveCta(lang)}
                </span>
              </a>
            ) : (
              <Link
                to={hrefFor("lp.kickstarter", lang)}
                className="block w-full px-6 py-1 no-underline transition-colors"
                style={{ fontSize: "0.72rem" }}
                onClick={() => {
                  setMenuOpen(false);
                  pushGtmEvent("nav_click", { nav_item: "vip", nav_lang: lang });
                }}
              >
                <span className="block border border-primary/40 py-3.5 text-center text-primary uppercase tracking-[0.2em] hover:bg-primary/10">
                  VIP — 40% off
                </span>
              </Link>
            )}

          </div>
        </div>
      )}
    </>
  );
};

export default Navbar;
