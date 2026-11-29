import { hrefFor, localePath } from "@/i18n/routeRegistry";
import { useEffect, useRef, useState, useCallback, lazy, Suspense } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { z } from "zod";
import SEO from "@/components/SEO";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import RelatedGuides from "@/components/RelatedGuides";
import DeReservationCta from "@/components/de/DeReservationCta";
import FitToolContent, { FitBreadcrumbs } from "@/components/FitToolContent";
import { FIT_JSONLD, FIT_JSONLD_DE } from "@/seo/fit-jsonld";
import fitScanTip from "@/assets/fit-scan-tip.png";
import { isValidLang, type Lang } from "@/lib/i18n";
import { getAttribution } from "@/lib/attribution";
import { buildLeadAttribution } from "@/lib/meta-capi";
import { tFit } from "@/lib/i18n-fitscan";
import { getImageLandmarker, getVideoLandmarker, hasWebGL, resetLandmarkers } from "@/lib/face-landmarker";
import { detectCardCornersInRegion } from "@/lib/card-corner-detection";
import { classifyCardSample } from "@/lib/card-detection";
import {
  calculateMeasurements,
  getRecommendation,
  LANDMARKS,
  MeasurementError,
  EMPTY_BRIDGE_ANSWERS,
  type BridgeQuizAnswers,
  type Measurements,
  type NormalizedLandmark,
  type Point,
  type Recommendation,
} from "@/lib/face-measurements";
import { detectFaceShape, type FaceShapeResult } from "@/lib/face-shape";
import { loadQuizPrior, reconcileScan } from "@/lib/fit-quiz-prior";
import { saveScanResult } from "@/lib/scan-result-store";
import { useIsMobile } from "@/hooks/use-mobile";
import { useFitLensScript } from "@/hooks/use-fitlens-script";
import { FITLENS_ENABLED } from "@/lib/fitlens-embed";
import FitWelcomeNoScan from "@/components/FitWelcomeNoScan";
import {
  normalizeCaseNo,
  readScanContext,
  writeScanContext,
  type BespokeScanContext,
} from "@/lib/bespoke-scan-context";
import { MEASUREMENT_RANGES, type MeasurementKey } from "@/data/bespoke-options";
import {
  applyFitLensToBespokeConfig,
  parseFitLensEvent,
  readResultTimestamp,
  type FitLensMeasurements,
} from "@/lib/fitlens-result";
import { createFitLensResultDedupe } from "@/lib/fitlens-result-dedupe";
import { recordFitLensEvent } from "@/lib/fitlens-verify";
// Lazy so the QR library never ships in the mobile path.
const QRCodeSVG = lazy(() => import("qrcode.react").then((m) => ({ default: m.QRCodeSVG })));

const DESKTOP_QR_QUERY = "(hover: hover) and (pointer: fine) and (min-width: 1024px)";

/** Current page URL for the phone: keep params, drop debug, tag as desktop QR. */
export function buildDesktopQrUrl(href: string, sid?: string): string {
  const u = new URL(href);
  u.searchParams.delete("debug");
  if (sid && !u.searchParams.has("sid")) u.searchParams.set("sid", sid);
  u.searchParams.set("utm_source", "desktop_qr");
  u.searchParams.set("utm_medium", "qr");
  u.hash = "";
  return u.toString();
}

function useDesktopQr(): boolean {
  const [on, setOn] = useState(
    () => typeof window !== "undefined" && window.matchMedia?.(DESKTOP_QR_QUERY).matches === true,
  );
  useEffect(() => {
    const mq = window.matchMedia?.(DESKTOP_QR_QUERY);
    if (!mq) return;
    const update = () => setOn(mq.matches);
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  return on;
}

import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { clarityEvent, claritySet } from "@/lib/clarity";
import { pushGtmEvent } from "@/lib/gtm";
import { trackFitScanComplete } from "@/lib/ga4-funnel";

const GOLD = "#CAA449";
const BG = "#080807";
const MUTED = "#888888";

const pushEvent = (event: string, params: Record<string, unknown> = {}) => {
  if (typeof window === "undefined") return;
  const w = window as unknown as { dataLayer?: Record<string, unknown>[] };
  w.dataLayer = w.dataLayer || [];
  w.dataLayer.push({ event, ...params });
};

const haptic = (pattern: number | number[]) => {
  if (typeof navigator !== "undefined" && navigator.vibrate) {
    navigator.vibrate(pattern);
  }
};

const renderWordmarkBadge = (label: string) =>
  label.split(/(WOOLET)/).map((part, i) =>
    part === "WOOLET" ? (
      <span key={i} className="font-wordmark">WOOLET</span>
    ) : (
      <span key={i}>{part}</span>
    )
  );

type Step = "welcome" | "camera" | "analyzing" | "annotate" | "email-gate" | "result" | "result-sent";

/* ─────────────── Analyzing (progress) ─────────────── */

function AnalyzingStep({ previewUrl, lang }: { previewUrl?: string; lang: Lang }) {
  // Estimated duration ~12s for Gemini round-trip. We animate towards 92% and
  // hold there until the parent transitions to the next step.
  const ESTIMATE_MS = 12000;
  const [progress, setProgress] = useState(4);
  const [stageIdx, setStageIdx] = useState(0);

  const stages = [
    tFit(lang, "analyzing.stage1"),
    tFit(lang, "analyzing.stage2"),
    tFit(lang, "analyzing.stage3"),
    tFit(lang, "analyzing.stage4"),
    tFit(lang, "analyzing.stage5"),
  ];

  useEffect(() => {
    const started = Date.now();
    const id = window.setInterval(() => {
      const elapsed = Date.now() - started;
      const pct = Math.min(92, Math.round((elapsed / ESTIMATE_MS) * 92));
      setProgress(pct);
      const s = Math.min(stages.length - 1, Math.floor(pct / 20));
      setStageIdx(s);
    }, 200);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 24,
        padding: "32px 20px",
        textAlign: "center",
        color: "#f0ece4",
      }}
    >
      {previewUrl && (
        <div
          style={{
            width: 140,
            height: 140,
            borderRadius: "50%",
            overflow: "hidden",
            border: `2px solid ${GOLD}`,
            boxShadow: `0 0 0 6px rgba(202,164,73,0.12)`,
            position: "relative",
          }}
        >
          <img
            src={previewUrl}
            alt="Preview of your captured face photo for the fit scan"
            style={{ width: "100%", height: "100%", objectFit: "cover", filter: "brightness(0.75)" }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "conic-gradient(from 0deg, transparent 0deg, rgba(202,164,73,0.55) 90deg, transparent 180deg)",
              animation: "fitscan-spin 1.4s linear infinite",
            }}
          />
        </div>
      )}

      <style>{`@keyframes fitscan-spin { to { transform: rotate(360deg); } }`}</style>

      <div style={{ fontFamily: "Cormorant Garamond, serif", fontSize: 26, lineHeight: 1.2 }}>
        {tFit(lang, "analyzing.title")}
      </div>

      <div
        style={{
          width: "100%",
          maxWidth: 360,
          height: 6,
          background: "rgba(255,255,255,0.08)",
          borderRadius: 999,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${progress}%`,
            height: "100%",
            background: `linear-gradient(90deg, ${GOLD}, #e6c779)`,
            transition: "width 200ms linear",
          }}
        />
      </div>

      <div style={{ fontSize: 13, color: MUTED, minHeight: 18 }}>
        {stages[stageIdx]} <span style={{ color: GOLD, marginLeft: 6 }}>{progress}%</span>
      </div>

      <div style={{ fontSize: 12, color: MUTED, maxWidth: 320 }}>
        {tFit(lang, "analyzing.footnote")}
      </div>
    </div>
  );
}

/* ─────────────── Bridge Quiz (runs during analysis) ─────────────── */

interface BridgeQuizProps {
  answers: BridgeQuizAnswers;
  onChange: (next: BridgeQuizAnswers) => void;
  onSubmit: () => void;
  onSkip: () => void;
  analyzingReady: boolean;
  lang: Lang;
}

function BridgeQuizStep({ answers, onChange, onSubmit, onSkip, analyzingReady, lang }: BridgeQuizProps) {
  const questions: Array<{
    key: keyof BridgeQuizAnswers;
    q: string;
    options: Array<{ value: string; label: string }>;
  }> = [
    {
      key: "slipping",
      q: lang === "de" ? "Rutscht deine Brille auf der Nase nach unten?" : "Do your glasses slide down your nose?",
      options: [
        { value: "yes", label: lang === "de" ? "Ja, oft" : "Yes, often" },
        { value: "sometimes", label: lang === "de" ? "Manchmal" : "Sometimes" },
        { value: "no", label: lang === "de" ? "Nein" : "No" },
      ],
    },
    {
      key: "marks",
      q: lang === "de" ? "Hinterlässt die Brille Abdrücke oder drückt sie an der Nase?" : "Do frames leave marks or pinch the sides of your nose?",
      options: [
        { value: "yes", label: lang === "de" ? "Ja, rote Abdrücke" : "Yes, red marks" },
        { value: "a_bit", label: lang === "de" ? "Ein wenig" : "A little" },
        { value: "no", label: lang === "de" ? "Nein" : "No" },
      ],
    },
    {
      key: "lashes",
      q: lang === "de" ? "Berühren deine Wimpern die Gläser?" : "Do your lashes brush against the lenses?",
      options: [
        { value: "yes", label: lang === "de" ? "Ja" : "Yes" },
        { value: "no", label: lang === "de" ? "Nein" : "No" },
      ],
    },
  ];

  const allAnswered = questions.every((q) => answers[q.key] != null);

  return (
    <div
      style={{
        width: "100%",
        maxWidth: 460,
        marginTop: 8,
        padding: "18px 18px 16px",
        borderRadius: 12,
        border: "1px solid rgba(202,164,73,0.22)",
        background: "rgba(255,255,255,0.02)",
        textAlign: "left",
      }}
    >
      <div style={{ fontSize: 12, letterSpacing: 1.4, color: GOLD, marginBottom: 6, textTransform: "uppercase" }}>
        {lang === "de" ? "Während der Messung - 3 kurze Fragen" : "While we measure — 3 quick questions"}
      </div>
      <div style={{ fontSize: 13, color: "#c9c4bb", marginBottom: 14, lineHeight: 1.45 }}>
        {lang === "de" ? "Deine Antworten helfen uns, die richtige Stegbreite zu empfehlen." : "Answers help us route you to the right bridge width (007, 009 or bespoke)."}
      </div>

      {questions.map((q) => (
        <div key={q.key} style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 13, color: "#f0ece4", marginBottom: 8 }}>{q.q}</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {q.options.map((opt) => {
              const active = answers[q.key] === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() =>
                    onChange({ ...answers, [q.key]: opt.value as never })
                  }
                  style={{
                    padding: "7px 12px",
                    borderRadius: 2,
                    border: `1px solid ${active ? GOLD : "rgba(255,255,255,0.14)"}`,
                    background: active ? "rgba(202,164,73,0.14)" : "transparent",
                    color: active ? GOLD : "#d7d2c8",
                    fontSize: 12.5,
                    cursor: "pointer",
                    fontFamily: "inherit",
                    transition: "all 140ms ease",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 8 }}>
        <button
          type="button"
          onClick={onSubmit}
          disabled={!allAnswered}
          style={{
            flex: 1,
            padding: "11px 14px",
            borderRadius: 2,
            border: "none",
            background: allAnswered ? GOLD : "rgba(202,164,73,0.28)",
            color: "#0B0A09",
            fontSize: 13,
            fontWeight: 600,
            letterSpacing: 0.4,
            cursor: allAnswered ? "pointer" : "not-allowed",
            fontFamily: "inherit",
          }}
        >
          {analyzingReady ? (lang === "de" ? "Empfehlung ansehen" : "See my recommendation") : (lang === "de" ? "Antworten speichern" : "Save answers")}
        </button>
        <button
          type="button"
          onClick={onSkip}
          style={{
            padding: "11px 14px",
            borderRadius: 2,
            border: "1px solid rgba(255,255,255,0.14)",
            background: "transparent",
            color: MUTED,
            fontSize: 12.5,
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          {lang === "de" ? "Überspringen" : "Skip"}
        </button>
      </div>
      {analyzingReady && (
        <div style={{ fontSize: 12, color: GOLD, marginTop: 10, textAlign: "center" }}>
          {lang === "de" ? "✓ Messung abgeschlossen - absenden oder überspringen." : "✓ Scan finished — submit or skip to see your fit."}
        </div>
      )}
    </div>
  );
}



const emailSchema = z.string().trim().email("Enter a valid email address").max(255);

interface CapturedFrame {
  dataUrl: string;
  width: number;
  height: number;
  landmarks: NormalizedLandmark[];
  /** In-memory canvas of the captured frame; used for auto corner detection. */
  canvas?: HTMLCanvasElement;
  /**
   * When set, the capture was produced by the multi-frame stabilizer:
   * 3 s of MediaPipe video frames, pose- and card-gated, with median
   * face-width-mm chosen as the canonical sample. Callers can skip the
   * server-side detection roundtrip and use these coordinates directly.
   */
  stabilized?: {
    cardCorners: [Point, Point];
    faceEdges: [Point, Point];
    medianFaceWidthMm: number;
    frameCount: number;
  };
}

/* ─────────────── Welcome ─────────────── */

function WelcomeStep({
  lang,
  onStart,
  disabled = false,
  isMobile,
  onFitLensOpen,
  caseContext = null,
  onCaseEntered,
}: {
  lang: Lang;
  onStart: () => void;
  disabled?: boolean;
  isMobile: boolean;
  onFitLensOpen?: () => void;
  caseContext?: BespokeScanContext | null;
  onCaseEntered?: (caseNo: string) => void;
}) {
  // A bespoke case ties the scan to an order; without one the widget gets a
  // random per-attempt reference, exactly as before.
  const { openFitLens } = useFitLensScript({ sessionRef: caseContext?.caseNo ?? null });
  const [caseInput, setCaseInput] = useState("");
  const [caseError, setCaseError] = useState(false);
  const fitlensBtnRef = useRef<HTMLButtonElement>(null);
  // QR handoff target: the same page opened on a phone (sid marks the handoff).
  const [handoffSid] = useState(() =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36),
  );
  const desktopQr = useDesktopQr();
  const showDesktopQr = FITLENS_ENABLED && desktopQr && !isMobile;
  const phoneUrl =
    typeof window === "undefined" ? "" : buildDesktopQrUrl(window.location.href, handoffSid);
  const qrShownRef = useRef(false);
  useEffect(() => {
    if (!showDesktopQr || qrShownRef.current) return;
    qrShownRef.current = true;
    clarityEvent("fit_desktop_qr_shown");
    pushGtmEvent("fit_desktop_qr_shown", { page: window.location.pathname });
  }, [showDesktopQr]);
  const steps = lang === "de" ? [
    { n: "01", title: "Passform messen antippen", body: "FitLens öffnet ein sicheres Fenster und fragt nach dem Kamerazugriff." },
    { n: "02", title: isMobile ? "Smartphone auf Armlänge halten" : "Auf Augenhöhe vor die Webcam setzen", body: "Gerade in die Kamera schauen, Haare zurücknehmen und Brille absetzen. Keine Karte, kein Lineal." },
    { n: "03", title: "Maße erhalten", body: "Gesichtsbreite, Steg und PD in etwa 60 Sekunden - danach empfehlen wir 007, 009 oder Maßanfertigung." },
  ] : [
    { n: "01", title: "Tap “Find my fit”", body: "FitLens opens in a secure window and asks for camera access." },
    { n: "02", title: isMobile ? "Hold your phone at arm's length" : "Sit facing your webcam at eye level", body: "Face the camera straight on, push your hair back and take your glasses off. No card, no ruler." },
    { n: "03", title: "Get your measurements", body: "Face width, bridge and PD in about 60 seconds — then we route you to 007, 009 or bespoke." },
  ];



  if (!FITLENS_ENABLED) return <FitWelcomeNoScan lang={lang} isMobile={isMobile} />;

  return (
    <div className="flex flex-col gap-8">
      <FitBreadcrumbs current="scan" lang={lang} />
      <div className="woolet-eyebrow">
        <div className="woolet-eyebrow-line" />
        <span className="woolet-eyebrow-text">{tFit(lang, "welcome.eyebrow")}</span>
      </div>
      <h1
        className="font-display text-woolet-white"
        style={{ fontSize: isMobile ? "2.25rem" : "clamp(2.5rem, 5.5vw, 3.75rem)", fontWeight: 300, lineHeight: 1.05 }}
      >
        {tFit(lang, "welcome.h1_pre")} <em className="italic" style={{ color: GOLD }}>{tFit(lang, "welcome.h1_em")}</em>
      </h1>
      <p className="text-cream-dim" style={{ fontSize: isMobile ? "1.05rem" : "1.1rem", fontWeight: 300, lineHeight: 1.55 }}>
        {tFit(lang, "welcome.subtitle")}
      </p>

      {/* One primary path: the whole FitLens card is a single click target */}
      <section aria-label="Measure your face" className="flex flex-col gap-4 mt-1">
        <div
          role="button"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          aria-label={tFit(lang, "welcome.cta_fitlens")}
          onClick={(e) => {
            if (disabled) return;
            const target = e.target as HTMLElement;
            if (target.closest("a") || target.closest("button")) return;
            fitlensBtnRef.current?.click();
          }}
          onKeyDown={(e) => {
            if (disabled) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              fitlensBtnRef.current?.click();
            }
          }}
          style={{
            position: "relative",
            border: `1.5px solid ${GOLD}`,
            background: "rgba(202,164,73,0.06)",
            borderRadius: 12,
            padding: isMobile ? "24px 18px 20px" : "28px 26px 24px",
            display: "grid",
            gridTemplateColumns: showDesktopQr ? "1fr auto" : "1fr",
            gap: isMobile ? 18 : 28,
            alignItems: "center",
            cursor: disabled ? "not-allowed" : "pointer",
          }}
        >
          <div
            style={{
              position: "absolute",
              top: -10,
              left: 16,
              background: GOLD,
              color: BG,
              fontFamily: "Barlow, sans-serif",
              fontWeight: 600,
              fontSize: isMobile ? "0.65rem" : "0.6rem",
              letterSpacing: "0.18em",
              textTransform: "uppercase",
              padding: "3px 10px",
              borderRadius: 2,
            }}
          >
            {lang === "de" ? "Empfohlen" : "Recommended"}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? 14 : 12, minWidth: 0 }}>
            <h2
              style={{
                fontFamily: "Cormorant Garamond, serif",
                fontWeight: 400,
                fontSize: isMobile ? "1.7rem" : "1.6rem",
                color: "#f0ece4",
                lineHeight: 1.1,
                margin: 0,
              }}
            >
              FitLens <em style={{ color: GOLD }}>· ~20 {lang === "de" ? "Sekunden" : "seconds"}</em>
            </h2>
            <ul
              style={{
                listStyle: "none",
                margin: 0,
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: isMobile ? 10 : 8,
                fontFamily: "Barlow, sans-serif",
              }}
            >
              {(lang === "de" ? [
                "Genauigkeit bis ±1,5 mm - ein Maßband erreicht meist nur ±5 mm",
                "Erfasst Gesichtsbreite, Steg und PD in einer Messung",
                "Empfiehlt automatisch 007, 009 oder Maßanfertigung (145–160 mm)",
                "Läuft im Browser. Es wird nichts hochgeladen.",
              ] : [
                "Accurate to ±1.5 mm — a tape measure is ±5 mm at best",
                "Captures face width, bridge and PD in one shot",
                "Auto-routes to 007, 009 or bespoke (145–160 mm)",
                "Runs in your browser. Nothing uploaded.",
              ]).map((b) => (
                <li
                  key={b}
                  style={{
                    display: "flex",
                    gap: 10,
                    alignItems: "flex-start",
                    fontSize: isMobile ? "0.95rem" : "0.85rem",
                    color: "rgba(240,236,228,0.85)",
                    fontWeight: 300,
                    lineHeight: 1.5,
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: GOLD,
                      marginTop: isMobile ? 7 : 8,
                      flexShrink: 0,
                    }}
                  />
                  {b}
                </li>
              ))}
            </ul>

            {caseContext ? (
              <div
                style={{
                  border: `1px solid ${GOLD}`,
                  borderRadius: 2,
                  padding: "10px 14px",
                  fontFamily: "Barlow, sans-serif",
                  fontSize: "0.8rem",
                  color: "#f0ece4",
                  letterSpacing: "0.02em",
                }}
              >
                 {lang === "de" ? "Messung für" : "Scanning for"} <strong style={{ color: GOLD }}>{caseContext.caseNo}</strong>
                 {caseContext.firstName ? ` - ${caseContext.firstName}` : ""}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label
                  htmlFor="bespoke-case-no"
                  style={{
                    fontFamily: "Barlow, sans-serif",
                    fontSize: "0.72rem",
                    letterSpacing: "0.12em",
                    textTransform: "uppercase",
                    color: "rgba(240,236,228,0.55)",
                  }}
                >
                   {lang === "de" ? "Nummer der Maßanfertigung (optional)" : "Bespoke order number (optional)"}
                </label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    id="bespoke-case-no"
                    value={caseInput}
                    onChange={(e) => {
                      setCaseInput(e.target.value);
                      setCaseError(false);
                    }}
                    placeholder="WLT-BSP-…"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      background: "transparent",
                      border: `1px solid ${caseError ? "#C13A2E" : "rgba(240,236,228,0.22)"}`,
                      borderRadius: 2,
                      padding: "10px 12px",
                      color: "#f0ece4",
                      fontFamily: "Barlow, sans-serif",
                      fontSize: "0.85rem",
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const normalized = normalizeCaseNo(caseInput);
                      if (!normalized) {
                        setCaseError(true);
                        return;
                      }
                      onCaseEntered?.(normalized);
                    }}
                    style={{
                      border: `1px solid ${GOLD}`,
                      background: "transparent",
                      color: GOLD,
                      fontFamily: "Barlow, sans-serif",
                      fontSize: "0.78rem",
                      padding: "10px 16px",
                      borderRadius: 2,
                      cursor: "pointer",
                    }}
                  >
                    {lang === "de" ? "Verknüpfen" : "Attach"}
                  </button>
                </div>
                {caseError && (
                  <span style={{ color: "#C13A2E", fontSize: "0.74rem", fontFamily: "Barlow, sans-serif" }}>
                    {lang === "de" ? "Das ist keine gültige Woolet Bestellnummer. Beispiel: WLT-BSP-2026-0001." : "That is not a Woolet order number. It looks like WLT-BSP-2026-0001."}
                  </span>
                )}
              </div>
            )}

            <button
              ref={fitlensBtnRef}
              type="button"
              disabled={disabled}
              onClick={() => {
                openFitLens();
                onFitLensOpen?.();
                pushEvent("fit_fitlens_open", { device: isMobile ? "mobile" : "desktop" });
              }}
              style={{
                background: disabled ? "rgba(202,164,73,0.3)" : GOLD,
                color: BG,
                fontFamily: "Barlow, sans-serif",
                fontWeight: 500,
                fontSize: isMobile ? "0.85rem" : "0.78rem",
                padding: isMobile ? "20px 28px" : "18px 28px",
                letterSpacing: "0.22em",
                textTransform: "uppercase",
                border: "none",
                borderRadius: 2,
                cursor: disabled ? "not-allowed" : "pointer",
                height: isMobile ? 56 : 52,
                width: "100%",
                marginTop: 4,
              }}
            >
              {disabled ? tFit(lang, "welcome.cta_unavailable") : tFit(lang, "welcome.cta_fitlens")}
            </button>

            <p
              style={{
                margin: 0,
                fontFamily: "Barlow, sans-serif",
                fontSize: isMobile ? "0.82rem" : "0.75rem",
                color: MUTED,
                fontWeight: 300,
                lineHeight: 1.5,
              }}
            >
              {lang === "de"
                ? (isMobile ? "Öffnet sich hier und nutzt deine Frontkamera. Am besten bei Tageslicht: Bei Kunstlicht kann das Ergebnis zu schmal ausfallen. Keine Karte, kein Lineal." : "Öffnet sich hier und nutzt deine Webcam. Am besten bei Tageslicht: Bei Kunstlicht kann das Ergebnis zu schmal ausfallen. Keine Karte, kein Lineal.")
                : (isMobile ? "Opens right here and uses your front camera. Scan in daylight - under artificial light the result can come out too narrow. No card, no ruler." : "Opens right here and uses your webcam. Scan in daylight - under artificial light the result can come out too narrow. No card, no ruler.")}
            </p>
          </div>

          {showDesktopQr && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
                paddingLeft: 26,
                borderLeft: "1px solid rgba(240,236,228,0.12)",
                minWidth: 210,
              }}
            >
              <span
                style={{
                  fontFamily: "Barlow, sans-serif",
                  fontSize: "0.75rem",
                  letterSpacing: "0.22em",
                  textTransform: "uppercase",
                  color: "rgba(240,236,228,0.7)",
                  fontWeight: 600,
                }}
              >
                {tFit(lang, "qr.desktop_copy")}
              </span>
              <div
                role="img"
                aria-label={tFit(lang, "qr.alt")}
                style={{ background: "#fff", padding: 10, borderRadius: 2, lineHeight: 0, width: 164, height: 164 }}
              >
                <Suspense fallback={null}>
                  {phoneUrl && <QRCodeSVG value={phoneUrl} size={144} level="M" includeMargin={false} title={tFit(lang, "qr.alt")} />}
                </Suspense>
              </div>
              <span
                style={{
                  fontFamily: "Barlow, sans-serif",
                  fontSize: "0.78rem",
                  color: MUTED,
                  fontWeight: 300,
                  textAlign: "center",
                  lineHeight: 1.45,
                }}
              >
                {lang === "de" ? "Oder per Webcam mit „Passform messen“." : "Or use your webcam with Find my fit."}
              </span>
            </div>
          )}
        </div>

        <p
          style={{
            color: MUTED,
            fontSize: isMobile ? "0.85rem" : "0.78rem",
            fontFamily: "Barlow, sans-serif",
            fontWeight: 300,
            textAlign: "center",
            lineHeight: 1.5,
            margin: 0,
          }}
        >
          {tFit(lang, "welcome.cta_note")}
        </p>

        <p
          style={{
            margin: 0,
            textAlign: "center",
            fontFamily: "Barlow, sans-serif",
            fontSize: isMobile ? "0.88rem" : "0.82rem",
            color: MUTED,
            fontWeight: 300,
            lineHeight: 1.6,
          }}
        >
          {lang === "de" ? "Keine Kamera? " : "No camera? "}
          <Link
            to={lang === "de" ? "/de/fit/manual" : localePath(lang, "/fit/manual")}
            onClick={() => pushEvent("fit_manual_alt_click", { source: "welcome_text_link" })}
            style={{ color: GOLD, textDecoration: "underline", textUnderlineOffset: 3 }}
          >
            {tFit(lang, "welcome.manual_link")}
          </Link>
        </p>
      </section>

      {/* Third path — no measurement, just a quick quiz */}
      <Link
        to={lang === "de" ? "/de/fit/quick" : localePath(lang, "/fit/quick")}
        onClick={() => pushEvent("fit_quick_open", { source: "welcome_compare" })}
        style={{
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          alignItems: isMobile ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: isMobile ? 12 : 16,
          padding: isMobile ? "18px" : "14px 18px",
          border: "1px dashed rgba(240,236,228,0.18)",
          background: "rgba(255,255,255,0.015)",
          borderRadius: 8,
          textDecoration: "none",
          color: "#f0ece4",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? 4 : 2, minWidth: 0 }}>
          <span style={{
            fontFamily: "Barlow, sans-serif", fontSize: isMobile ? "1rem" : "0.95rem",
            fontWeight: 500, color: "#f0ece4",
          }}>
            {lang === "de" ? "Noch nicht bereit für die Messung?" : "Not ready to measure?"}
          </span>
          <span style={{
            color: MUTED, fontFamily: "Barlow, sans-serif",
            fontSize: isMobile ? "0.9rem" : "0.82rem", fontWeight: 300,
            lineHeight: 1.45,
          }}>
            {lang === "de" ? "Beantworte 2-3 kurze Fragen für eine ungefähre Größe in 30 Sekunden." : "Answer 2–3 quick questions (hat size, nose width) for a rough size in 30 sec."}
          </span>
        </div>
        <span style={{
          color: GOLD, fontFamily: "Barlow, sans-serif", fontSize: isMobile ? "0.78rem" : "0.7rem",
          letterSpacing: "0.2em", textTransform: "uppercase", fontWeight: 500,
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}>
          {lang === "de" ? "Quiz starten →" : "Take quiz →"}
        </span>
      </Link>

      <div
        style={{
          borderRadius: 12,
          border: `1px solid rgba(202,164,73,0.35)`,
          background: "rgba(202,164,73,0.06)",
          padding: isMobile ? "18px" : "16px 18px",
          display: "flex",
          alignItems: "flex-start",
          gap: 12,
        }}
      >
        <svg width={isMobile ? 22 : 20} height={isMobile ? 22 : 20} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }}>
          <circle cx="12" cy="12" r="9" stroke={GOLD} strokeWidth="1.5" />
          <path d="M8.5 12.2l2.4 2.4 4.6-4.8" stroke={GOLD} strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <p
          style={{
            color: "rgba(240,236,228,0.88)",
            fontFamily: "Barlow, sans-serif",
            fontSize: isMobile ? "1rem" : "0.9rem",
            fontWeight: 300,
            lineHeight: 1.6,
            margin: 0,
          }}
        >
          <strong style={{ color: "#fff", fontWeight: 500 }}>{lang === "de" ? "Keine Karte nötig." : "No card needed."}</strong>{" "}
          {lang === "de" ? "FitLens misst direkt über die Kamera und funktioniert mit Smartphone oder Webcam." : "FitLens scales your face straight from the camera — works on a laptop webcam or a phone."}
        </p>
      </div>

      <ol
        className={`flex flex-col m-0 p-0 ${isMobile ? "gap-6 pt-3" : "gap-5 pt-2"}`}
        style={{ listStyle: "none", fontFamily: "Barlow, sans-serif" }}
      >
        {steps.map((s) => (
          <li key={s.n} className="flex items-start gap-4">
            <span
              aria-hidden
              style={{
                color: GOLD,
                fontFamily: "Cormorant Garamond, serif",
                fontSize: isMobile ? "1.65rem" : "1.5rem",
                fontWeight: 300,
                fontStyle: "italic",
                minWidth: isMobile ? 40 : 36,
                lineHeight: 1,
                paddingTop: 2,
              }}
            >
              {s.n}
            </span>
            <div className="flex flex-col gap-1">
              <span
                style={{
                  color: "rgba(255,255,255,0.95)",
                  fontSize: isMobile ? "1.1rem" : "1.05rem",
                  fontWeight: 500,
                  letterSpacing: "0.01em",
                }}
              >
                {s.title}
              </span>
              <span style={{ color: MUTED, fontSize: isMobile ? "1rem" : "0.92rem", fontWeight: 300, lineHeight: 1.5 }}>
                {s.body}
              </span>
            </div>
          </li>
        ))}
      </ol>


    </div>
  );
}

/* ─────────────── Camera ─────────────── */

type CameraErrorType = "permission_denied" | "no_camera" | "camera_constraints" | "camera_error";

interface CameraStepProps {
  lang: Lang;
  onCaptured: (frame: CapturedFrame) => void;
  onError: (msg: string, kind?: "recoverable" | "unsupported", cameraErrorType?: CameraErrorType) => void;
  isMobile: boolean;
}

function CameraStep({ lang, onCaptured, onError, isMobile }: CameraStepProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const lumRafRef = useRef<number>(0);
  const stabilizeRafRef = useRef<number>(0);
  const capturedRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stabilizing, setStabilizing] = useState(false);
  const [stabilizeProgress, setStabilizeProgress] = useState(0);
  const [stabilizeValid, setStabilizeValid] = useState(0);
  type ScanDiag = {
    total: number;
    valid: number;
    noFace: number;
    poseOff: number;
    cardLow: number;
    measErr: number;
    lastYawDeg: number | null;
    lastPitchDeg: number | null;
    lastRollDeg: number | null;
    lastCardConf: number | null;
    lastReason: string;
  };
  const emptyDiag: ScanDiag = {
    total: 0, valid: 0, noFace: 0, poseOff: 0, cardLow: 0, measErr: 0,
    lastYawDeg: null, lastPitchDeg: null, lastRollDeg: null, lastCardConf: null, lastReason: "—",
  };
  const [scanDiag, setScanDiag] = useState<ScanDiag>(emptyDiag);
  const [lighting, setLighting] = useState<"green" | "yellow" | "red">("yellow");
  const [cardState, setCardState] = useState<"none" | "ok" | "misaligned">("none");
  // Live card-edge tilt (deg) from detected top-edge corners. Null when no
  // card edge is detected yet. Drives the bubble-level under the card frame.
  const [cardTiltDeg, setCardTiltDeg] = useState<number | null>(null);
  const [cardOverride, setCardOverride] = useState(false);
  const [showCardOverride, setShowCardOverride] = useState(false);
  const cardMissingSinceRef = useRef<number | null>(null);
  const [distanceState, setDistanceState] = useState<"unknown" | "ok" | "too_close" | "too_far">("unknown");
  const [poseState, setPoseState] = useState<"unknown" | "ok" | "off">("unknown");
  // Lens guard: detects suspected wide-angle / ultra-wide front cameras using
  // face aspect ratio. A real human face in pixel space has height/width ≈
  // 1.35–1.7. Wide-angle distortion stretches width → ratio drops below ~1.25.
  // Requires a sustained streak of low-ratio samples to flip to "wide" so we
  // don't show a false warning on a single noisy landmark frame.
  const [lensState, setLensState] = useState<"unknown" | "ok" | "wide">("unknown");
  const lensWideStreakRef = useRef(0);
  const lensOkStreakRef = useRef(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [tipsOpen, setTipsOpen] = useState(false);
  // Device-orientation level (mobile only). roll = side-to-side tilt in degrees.
  // levelState: "unknown" before first reading or unsupported, "ok" when within
  // tolerance, "off" when phone is tilted. "needs-permission" on iOS 13+ until
  // the user taps the enable button (gesture-required by Safari).
  const [levelRoll, setLevelRoll] = useState<number | null>(null);
  const [levelState, setLevelState] = useState<"unknown" | "ok" | "off" | "needs-permission" | "unsupported">("unknown");
  const orientationHandlerRef = useRef<((e: DeviceOrientationEvent) => void) | null>(null);
  const STABILIZE_TARGET_MS = 3000;
  const STABILIZE_MAX_MS = 8000;
  const STABILIZE_MIN_VALID = 8;
  // Auto-retry: if the trimmed-sample spread (max-min faceWidthMm) exceeds
  // SPREAD_THRESHOLD_MM, the measurement is too noisy to commit. We silently
  // restart the round up to MAX_AUTO_RETRIES times before accepting the
  // best-effort result. Surfaces to the user via `autoRetryAttempt`.
  const MAX_AUTO_RETRIES = 2;
  const SPREAD_THRESHOLD_MM = 6;
  const [autoRetryAttempt, setAutoRetryAttempt] = useState(0);

  const attachOrientation = useCallback(() => {
    if (orientationHandlerRef.current) return;
    const handler = (e: DeviceOrientationEvent) => {
      const gamma = typeof e.gamma === "number" ? e.gamma : null;
      const beta = typeof e.beta === "number" ? e.beta : null;
      if (gamma === null || beta === null) return;
      // Roll = side-to-side tilt (gamma). Phone held upright in portrait selfie
      // posture has beta ≈ 60–100° and gamma ≈ 0°. Level when |gamma| < 4°.
      setLevelRoll(gamma);
      const usable = beta > 40 && beta < 120;
      setLevelState(usable && Math.abs(gamma) < 4 ? "ok" : "off");
    };
    orientationHandlerRef.current = handler;
    window.addEventListener("deviceorientation", handler, true);
  }, []);

  const requestLevelPermission = useCallback(async () => {
    type IOSOrientation = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<"granted" | "denied"> };
    const Ctor = (typeof DeviceOrientationEvent !== "undefined" ? DeviceOrientationEvent : null) as IOSOrientation | null;
    if (Ctor?.requestPermission) {
      try {
        const res = await Ctor.requestPermission();
        if (res === "granted") {
          attachOrientation();
        } else {
          setLevelState("unsupported");
        }
      } catch {
        setLevelState("unsupported");
      }
    } else {
      attachOrientation();
    }
  }, [attachOrientation]);

  useEffect(() => {
    if (!isMobile) return;
    if (typeof window === "undefined" || typeof DeviceOrientationEvent === "undefined") {
      setLevelState("unsupported");
      return;
    }
    type IOSOrientation = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<"granted" | "denied"> };
    const Ctor = DeviceOrientationEvent as IOSOrientation;
    if (typeof Ctor.requestPermission === "function") {
      setLevelState("needs-permission");
    } else {
      attachOrientation();
    }
    return () => {
      if (orientationHandlerRef.current) {
        window.removeEventListener("deviceorientation", orientationHandlerRef.current, true);
        orientationHandlerRef.current = null;
      }
    };
  }, [isMobile, attachOrientation]);

  const prevLevelStateRef = useRef(levelState);
  useEffect(() => {
    if (levelState === "ok" && prevLevelStateRef.current !== "ok") {
      haptic(40);
    }
    prevLevelStateRef.current = levelState;
  }, [levelState]);

  const deviceTip = isMobile
    ? tFit(lang, "camera.device_tip_mobile")
    : tFit(lang, "camera.device_tip_desktop");

  const stopAll = useCallback(() => {
    if (lumRafRef.current) cancelAnimationFrame(lumRafRef.current);
    if (stabilizeRafRef.current) cancelAnimationFrame(stabilizeRafRef.current);
    if (timerRef.current) { window.clearInterval(timerRef.current); timerRef.current = null; }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const performCapture = useCallback(async () => {
    if (capturedRef.current || busy || stabilizing) return;
    const v = videoRef.current;
    if (!v || v.readyState < 2) {
      onError(tFit(lang, "camera.err_not_ready"), "recoverable", "camera_error");
      return;
    }

    setBusy(true);
    setStabilizing(true);
    setStabilizeProgress(0);
    setStabilizeValid(0);
    setAutoRetryAttempt(0);

    const w = v.videoWidth;
    const h = v.videoHeight;

    let videoLm: Awaited<ReturnType<typeof getVideoLandmarker>>;
    try {
      videoLm = await getVideoLandmarker();
    } catch (err) {
      console.warn("[scan] landmarker init failed", err);
      setBusy(false);
      setStabilizing(false);
      onError(tFit(lang, "camera.err_init"), "recoverable", "camera_error");
      return;
    }

    interface ValidSample {
      landmarks: NormalizedLandmark[];
      corners: [Point, Point];
      faceEdges: [Point, Point];
      faceWidthMm: number;
    }
    let samples: ValidSample[] = [];
    let totalTicks = 0;
    let startTs = performance.now();
    let roundIndex = 0;

    const finalize = () => {
      // MAD-based outlier trim before median selection.
      // 1. Sort by faceWidthMm, take rough median.
      // 2. Compute MAD (median absolute deviation).
      // 3. Keep only samples within 2.5 * MAD of rough median (Hampel filter).
      // 4. Final median = middle element of trimmed set.
      // This removes 1-2 bad frames that would otherwise swing the result by ~10mm.
      let median: ValidSample | null = null;
      let spread = 0;
      let poolSize = 0;
      if (samples.length > 0) {
        const sorted = [...samples].sort((a, b) => a.faceWidthMm - b.faceWidthMm);
        const roughMed = sorted[Math.floor(sorted.length / 2)].faceWidthMm;
        const devs = sorted.map((s) => Math.abs(s.faceWidthMm - roughMed)).sort((a, b) => a - b);
        const mad = devs[Math.floor(devs.length / 2)] || 1;
        const threshold = Math.max(2, 2.5 * mad); // mm; floor of 2mm so we don't over-trim tight clusters
        const trimmed = sorted.filter((s) => Math.abs(s.faceWidthMm - roughMed) <= threshold);
        const pool = trimmed.length >= 3 ? trimmed : sorted;
        median = pool[Math.floor(pool.length / 2)];
        spread = pool[pool.length - 1].faceWidthMm - pool[0].faceWidthMm;
        poolSize = pool.length;
        console.info("[FitScan] capture stats", {
          round: roundIndex,
          rawSamples: samples.length,
          trimmedSamples: pool.length,
          rawMin: sorted[0].faceWidthMm,
          rawMax: sorted[sorted.length - 1].faceWidthMm,
          medianMm: median.faceWidthMm,
          trimmedSpreadMm: spread,
          madMm: mad,
        });
      }

      // Auto-retry guard: if spread is above threshold and we have retries
      // left, silently restart the round instead of committing a noisy result.
      // We require enough samples to trust the spread reading.
      const noisy = poolSize >= 3 && spread > SPREAD_THRESHOLD_MM;
      const tooFewSamples = samples.length < STABILIZE_MIN_VALID;
      if ((noisy || tooFewSamples) && roundIndex < MAX_AUTO_RETRIES) {
        roundIndex++;
        setAutoRetryAttempt(roundIndex);
        pushEvent("scan_auto_retry", {
          attempt: roundIndex,
          reason: noisy ? "spread_exceeded" : "too_few_samples",
          spread_mm: spread,
          valid_frames: samples.length,
        });
        beginRound();
        return;
      }

      setStabilizing(false);

      const cv = document.createElement("canvas");
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext("2d");
      if (!ctx) {
        setBusy(false);
        onError(tFit(lang, "camera.err_capture_failed"), "recoverable", "camera_error");
        return;
      }
      ctx.drawImage(v, 0, 0, w, h);
      const dataUrl = cv.toDataURL("image/jpeg", 0.92);

      capturedRef.current = true;
      stopAll();
      const validFrames = samples.length;
      const rejectedPct = totalTicks > 0 ? Math.round(((totalTicks - validFrames) / totalTicks) * 100) : 0;
      pushEvent("scan_captured", {
        stabilized: validFrames >= STABILIZE_MIN_VALID,
        valid_frames: validFrames,
        total_frames_attempted: totalTicks,
        median_face_width_mm: median?.faceWidthMm ?? null,
        rejected_pct: rejectedPct,
        auto_retries: roundIndex,
        final_spread_mm: spread,
      });
      onCaptured({
        dataUrl,
        width: w,
        height: h,
        landmarks: median?.landmarks ?? [],
        canvas: cv,
        stabilized: median
          ? {
              cardCorners: median.corners,
              faceEdges: median.faceEdges,
              medianFaceWidthMm: median.faceWidthMm,
              frameCount: validFrames,
            }
          : undefined,
      });
    };

    // Live diagnostic accumulators (mutated each tick, flushed to state ~6x/s).
    let diag = { ...emptyDiag };
    let lastDiagFlush = 0;
    const flushDiag = (force = false) => {
      const t = performance.now();
      if (!force && t - lastDiagFlush < 160) return;
      lastDiagFlush = t;
      setScanDiag({ ...diag });
    };

    const beginRound = () => {
      samples = [];
      totalTicks = 0;
      startTs = performance.now();
      diag = { ...emptyDiag };
      setScanDiag(emptyDiag);
      setStabilizeProgress(0);
      setStabilizeValid(0);
      if (stabilizeRafRef.current) cancelAnimationFrame(stabilizeRafRef.current);
      stabilizeRafRef.current = requestAnimationFrame(tick);
    };



    const tick = () => {
      totalTicks++;
      diag.total = totalTicks;
      const now = performance.now();
      const elapsed = now - startTs;
      setStabilizeProgress(Math.min(100, (elapsed / STABILIZE_TARGET_MS) * 100));

      let reason = "—";
      try {
        const res = videoLm.detectForVideo(v, now);
        const lms = res.faceLandmarks?.[0];
        if (!lms || lms.length < 478) {
          diag.noFace++;
          reason = "No face detected";
        } else {
          const lEye = lms[33], rEye = lms[263], nose = lms[1];
          const fHead = lms[LANDMARKS.forehead], chin = lms[LANDMARKS.chin];
          const faceLeft = lms[LANDMARKS.faceLeftTemple];
          const faceRight = lms[LANDMARKS.faceRightTemple];
          if (!(lEye && rEye && nose && fHead && chin && faceLeft && faceRight)) {
            diag.noFace++;
            reason = "Face landmarks incomplete";
          } else {
            const dx = rEye.x - lEye.x;
            const dy = rEye.y - lEye.y;
            const rollDeg = Math.abs(Math.atan2(dy, dx) * 180 / Math.PI);
            const midX = (lEye.x + rEye.x) / 2;
            const eyeW = Math.max(1e-4, Math.abs(rEye.x - lEye.x));
            const yawRatio = Math.abs((nose.x - midX) / eyeW);
            const faceH = Math.max(1e-4, chin.y - fHead.y);
            const pitchRatio = Math.abs(((nose.y - fHead.y) / faceH) - 0.55);
            // Approx degrees for display (rough mapping from ratios).
            const yawDeg = yawRatio * 50;
            const pitchDeg = pitchRatio * 50;
            diag.lastYawDeg = yawDeg;
            diag.lastPitchDeg = pitchDeg;
            diag.lastRollDeg = rollDeg;
            // Tighter pose gates for measurement accuracy:
            // - 5° yaw → ~0.4% projection error (~0.6mm). 12° → 2.2% (~3.5mm).
            // - Pitch affects face oval height/width ratio similarly.
            // Loose preview gate stays at 12°; sample acceptance uses strict.
            const faceFrontal = rollDeg < 5 && yawRatio < 0.10 && pitchRatio < 0.12;

            if (!faceFrontal) {
              diag.poseOff++;
              const parts: string[] = [];
              if (rollDeg >= 5) parts.push(`roll ${rollDeg.toFixed(0)}°`);
              if (yawRatio >= 0.10) parts.push(`yaw ${yawDeg.toFixed(0)}°`);
              if (pitchRatio >= 0.12) parts.push(`pitch ${pitchDeg.toFixed(0)}°`);
              reason = `Pose off (${parts.join(", ")})`;
            } else {
              const cx = ((faceLeft.x + faceRight.x) / 2) * w;
              const faceWpx = Math.abs((faceRight.x - faceLeft.x) * w);
              const bandW = Math.min(w, faceWpx * 1.5);
              const bandH = Math.max(40, faceWpx * 0.45);
              const bandX = Math.max(0, cx - bandW / 2);
              const bandY = Math.max(0, fHead.y * h - bandH);
              const corner = detectCardCornersInRegion(
                v,
                { x: bandX, y: bandY, w: bandW, h: bandH },
                w,
                h,
              );
              diag.lastCardConf = corner ? corner.confidence : 0;
              if (!corner || corner.confidence < 0.22) {
                diag.cardLow++;
                reason = corner
                  ? `Card confidence low (${Math.round(corner.confidence * 100)}%)`
                  : "Card not detected on forehead";
              } else {
                // Card-tilt gate: tilt > 2.5° distorts mmPerPx scale and
                // is the single largest source of measurement variance.
                // The on-screen bubble is gold/green at <2°; we allow a
                // touch of slack here to keep capture moving.
                const [cA, cB] = corner.corners;
                const tiltDeg = Math.abs(
                  Math.atan2(cB.y - cA.y, cB.x - cA.x) * 180 / Math.PI,
                );
                const tiltNorm = tiltDeg > 90 ? 180 - tiltDeg : tiltDeg;
                if (tiltNorm > 2.5) {
                  diag.cardLow++;
                  reason = `Card tilted ${tiltNorm.toFixed(1)}° — hold level`;
                } else {
                  const halfW = faceWpx / 2;
                  const expanded = halfW * 1.12;
                  const yMid = ((faceLeft.y + faceRight.y) / 2) * h;
                  const faceEdges: [Point, Point] = [
                    { x: Math.max(0, cx - expanded), y: yMid },
                    { x: Math.min(w, cx + expanded), y: yMid },
                  ];
                  try {
                    const m = calculateMeasurements(
                      lms, w,
                      corner.corners[0], corner.corners[1],
                      faceEdges[0], faceEdges[1],
                    );
                    samples.push({
                      landmarks: lms,
                      corners: corner.corners,
                      faceEdges,
                      faceWidthMm: m.faceWidthMm,
                    });
                    diag.valid = samples.length;
                    setStabilizeValid(samples.length);
                    reason = `Valid frame (${m.faceWidthMm} mm)`;
                    if (samples.length === STABILIZE_MIN_VALID) {
                      haptic([30, 60, 30]);
                    }
                  } catch (e) {
                    diag.measErr++;
                    const msg = e instanceof Error ? e.message : "Measurement out of range";
                    reason = `Measurement rejected: ${msg.split(".")[0]}`;
                  }
                }
              }
            }
          }
        }
      } catch {
        reason = "Landmarker error";
      }

      diag.lastReason = reason;
      flushDiag();

      // Keep going past TARGET_MS up to MAX_MS if we still don't have enough valid frames.
      const needMore = samples.length < STABILIZE_MIN_VALID;
      if (elapsed < STABILIZE_TARGET_MS || (needMore && elapsed < STABILIZE_MAX_MS)) {
        stabilizeRafRef.current = requestAnimationFrame(tick);
      } else {
        flushDiag(true);
        finalize();
      }
    };

    beginRound();
  }, [busy, stabilizing, cardState, cardOverride, poseState, levelState, isMobile, onCaptured, onError, stopAll]);

  const startTimer = useCallback(() => {
    if (busy || countdown !== null) return;
    // Piggy-back the iOS DeviceOrientation permission prompt on the capture
    // tap — the user already has their thumb on this button, so no separate
    // one-handed "tap to enable level" interaction is required.
    if (levelState === "needs-permission") {
      void requestLevelPermission();
    }
    setCountdown(3);
    timerRef.current = window.setInterval(() => {
      setCountdown((n) => {
        if (n === null) return null;
        if (n <= 1) {
          if (timerRef.current) { window.clearInterval(timerRef.current); timerRef.current = null; }
          performCapture();
          return null;
        }
        return n - 1;
      });
    }, 1000);
  }, [busy, countdown, performCapture, levelState, requestLevelPermission]);

  const cancelTimer = useCallback(() => {
    if (timerRef.current) { window.clearInterval(timerRef.current); timerRef.current = null; }
    setCountdown(null);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const start = async () => {
      try {
        // Ask for 1280x720 as a preference only. Hard `min` values threw
        // OverconstrainedError on devices (Android portrait reports 720x1280)
        // whose front camera can't satisfy them. Real track settings are read
        // below and drive the measurement scaling, so ideals are enough.
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: "user",
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            },
            audio: false,
          });
        } catch {
          // Last-chance retry with the barest possible constraints.
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "user" },
            audio: false,
          });
        }
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const v = videoRef.current;
        if (!v) return;
        v.srcObject = stream;
        await v.play();
        // Log actual stream settings — different browsers/devices may pick
        // different focal length, FOV, or crop. This is the single most
        // useful diagnostic when face-width disagrees across browsers.
        try {
          const track = stream.getVideoTracks()[0];
          const settings = track?.getSettings?.();
          const capabilities = (track as MediaStreamTrack & { getCapabilities?: () => MediaTrackCapabilities })?.getCapabilities?.();
          console.info("[FitScan] camera stream", {
            ua: navigator.userAgent,
            videoWidth: v.videoWidth,
            videoHeight: v.videoHeight,
            settings,
            capabilities,
            devicePixelRatio: window.devicePixelRatio,
          });
        } catch (e) {
          console.warn("[FitScan] camera stream introspection failed", e);
        }
        setReady(true);
        pushEvent("scan_camera_active");
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        let reason: string;
        let msgKey: string;
        if (name === "NotAllowedError" || name === "SecurityError") {
          reason = "permission_denied";
          msgKey = "camera.err_permission";
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          reason = "no_camera";
          msgKey = "camera.err_no_camera";
        } else if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
          reason = "camera_constraints";
          msgKey = "camera.err_constraints";
        } else {
          reason = "camera_error";
          msgKey = "camera.err_generic";
        }
        pushEvent("scan_error", { error_type: reason });
        // CLARITY EVENT: scan_error — mirror the dataLayer push so camera
        // failures are measurable in Clarity too.
        claritySet("scan_error_type", reason);
        clarityEvent("scan_error");
        onError(tFit(lang, msgKey), "recoverable", reason as CameraErrorType);
        return;
      }

      // Cheap luminance loop — warn about low light + live-detect the card on forehead.
      const sample = document.createElement("canvas");
      sample.width = 24; sample.height = 24;
      const sctx = sample.getContext("2d");
      // Forehead band sampler for card-on-forehead detection.
      const CARD_W = 80;
      const CARD_H = 32;
      const cardCv = document.createElement("canvas");
      cardCv.width = CARD_W; cardCv.height = CARD_H;
      const cctx = cardCv.getContext("2d", { willReadFrequently: true });
      let last = 0;
      let lastCard = 0;
      let lastFace = 0;
      let faceBusy = false;
      let videoLm: Awaited<ReturnType<typeof getVideoLandmarker>> | null = null;
      getVideoLandmarker().then((lm) => { if (!cancelled) videoLm = lm; }).catch(() => { /* noop */ });
      const tick = (ts: number) => {
        const v = videoRef.current;
        if (!v || v.readyState < 2) {
          lumRafRef.current = requestAnimationFrame(tick);
          return;
        }
        if (ts - last > 400 && sctx) {
          last = ts;
          try {
            sctx.drawImage(v, 0, 0, 24, 24);
            const d = sctx.getImageData(0, 0, 24, 24).data;
            let sum = 0;
            for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            const lum = sum / (d.length / 4);
            setLighting(lum > 100 ? "green" : lum > 70 ? "yellow" : "red");
          } catch { /* CORS */ }
        }
        // Card-on-forehead detection ~3x/sec: sample the upper-forehead band
        // inside the oval guide and compute mean vertical vs horizontal gradients.
        if (ts - lastCard > 300 && cctx) {
          lastCard = ts;
          try {
            const vw = v.videoWidth;
            const vh = v.videoHeight;
            if (vw > 0 && vh > 0) {
              // Forehead band: widened to y 12%–45% to tolerate variable
              // head position and card placement (users often hold the card
              // lower on the forehead than the reference photo suggests).
              const sxF = vw * 0.2;
              const syF = vh * 0.12;
              const swF = vw * 0.6;
              const shF = vh * 0.33;
              cctx.drawImage(v, sxF, syF, swF, shF, 0, 0, CARD_W, CARD_H);
              const img = cctx.getImageData(0, 0, CARD_W, CARD_H).data;
              const lumBuf = new Float32Array(CARD_W * CARD_H);
              for (let i = 0; i < CARD_W * CARD_H; i++) {
                const o = i * 4;
                lumBuf[i] = 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2];
              }
              let vSum = 0, hSum = 0, n = 0;
              const rowV = new Float32Array(CARD_H);
              for (let y = 1; y < CARD_H - 1; y++) {
                let rowVSum = 0;
                for (let x = 1; x < CARD_W - 1; x++) {
                  const i = y * CARD_W + x;
                  const dv = Math.abs(lumBuf[i + CARD_W] - lumBuf[i - CARD_W]);
                  const dh = Math.abs(lumBuf[i + 1] - lumBuf[i - 1]);
                  vSum += dv;
                  hSum += dh;
                  rowVSum += dv;
                  n++;
                }
                rowV[y] = rowVSum / Math.max(1, CARD_W - 2);
              }
              const vGrad = n > 0 ? vSum / n : 0;
              const hGrad = n > 0 ? hSum / n : 0;
              // Peak + median row-vertical-gradient → structural check that
              // rejects noisy backgrounds without a single dominant edge.
              const rowVals = Array.from(rowV.subarray(1, CARD_H - 1)).sort((a, b) => a - b);
              const peakRowV = rowVals.length ? rowVals[rowVals.length - 1] : 0;
              const medianRowV = rowVals.length ? rowVals[Math.floor(rowVals.length / 2)] : 0;
              const cls = classifyCardSample(vGrad, hGrad, { peakRowV, medianRowV });
              // Second-stage validation: when the gradient classifier says
              // "ok", confirm with the stricter corner detector that requires
              // a long contiguous straight horizontal edge spanning >=40% of
              // the ROI. This rejects hairlines, eyebrows, shirt collars,
              // and other near-horizontal but jagged/curved edges that fool
              // the row-gradient heuristic.
              let next = cls.nextState;
              if (next === "ok") {
                const corner = detectCardCornersInRegion(
                  v,
                  { x: sxF, y: syF, w: swF, h: shF },
                  vw,
                  vh,
                );
                if (!corner || corner.confidence < 0.28) {
                  // Edge looks card-ish in gradient stats but no straight
                  // continuous line found → likely hair/skin contour. Keep
                  // the user in "place card" rather than green-light.
                  next = "none";
                  setCardTiltDeg(null);
                } else {
                  const dx = corner.corners[1].x - corner.corners[0].x;
                  const dy = corner.corners[1].y - corner.corners[0].y;
                  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
                  // Normalise into [-90, 90] so a card rotated either way
                  // reads as a signed deviation from horizontal.
                  const norm = deg > 90 ? deg - 180 : deg < -90 ? deg + 180 : deg;
                  setCardTiltDeg(norm);
                }
              } else {
                setCardTiltDeg(null);
              }
              setCardState((prev) => {
                if (prev === next) return prev;
                return next;
              });
              // Track how long the card has been missing → after 5s offer a
              // manual override (some cards/skin tones fail local detection
              // even when the card is correctly placed — Gemini will still
              // validate post-capture).
              if (next === "none") {
                if (cardMissingSinceRef.current === null) cardMissingSinceRef.current = ts;
                else if (ts - cardMissingSinceRef.current > 5000) setShowCardOverride(true);
              } else {
                cardMissingSinceRef.current = null;
                setShowCardOverride(false);
                setCardOverride(false);
              }
            }
          } catch { /* CORS */ }
        }
        // Face distance + pose: run video landmarker ~1.4x/sec.
        if (ts - lastFace > 700 && videoLm && !faceBusy) {
          lastFace = ts;
          faceBusy = true;
          try {
            const vw = v.videoWidth;
            const vh = v.videoHeight;
            if (vw > 0 && vh > 0) {
              const res = videoLm.detectForVideo(v, ts);
              const lms = res.faceLandmarks?.[0];
              if (lms && lms.length >= 478) {
                let minX = 1, maxX = 0;
                for (let i = 0; i < lms.length; i++) {
                  const x = lms[i].x;
                  if (x < minX) minX = x;
                  if (x > maxX) maxX = x;
                }
                const facePctW = Math.max(0, Math.min(1, maxX - minX));
                // Mobile camera frame is portrait — relative width ~0.50–0.65 is ideal.
                // Above ~0.72 the face crowds the oval and the card edge gets clipped.
                const nextDist: typeof distanceState =
                  facePctW > 0.72 ? "too_close" : facePctW < 0.32 ? "too_far" : "ok";
                setDistanceState((prev) => (prev === nextDist ? prev : nextDist));

                // Pose lock: compute proxies for roll / yaw / pitch from
                // MediaPipe canonical landmarks. Capture is gated until the
                // user is facing the camera dead-on.
                //   33   = left eye outer corner
                //   263  = right eye outer corner
                //   1    = nose tip
                //   10   = forehead top center
                //   152  = chin tip
                const lEye = lms[33], rEye = lms[263], nose = lms[1];
                const fHead = lms[10], chin = lms[152];
                if (lEye && rEye && nose && fHead && chin) {
                  const dx = (rEye.x - lEye.x);
                  const dy = (rEye.y - lEye.y);
                  // Roll: tilt of the eye line vs horizontal (deg).
                  const rollDeg = Math.abs(Math.atan2(dy, dx) * 180 / Math.PI);
                  // Yaw proxy: nose tip x position relative to the midpoint
                  // between the eye outers, normalized by eye width. 0 = dead
                  // on; |0.18| ≈ ~15° head turn.
                  const midX = (lEye.x + rEye.x) / 2;
                  const eyeW = Math.max(1e-4, Math.abs(rEye.x - lEye.x));
                  const yawRatio = Math.abs((nose.x - midX) / eyeW);
                  // Pitch proxy: nose y between forehead and chin. 0.5 = level.
                  const faceH = Math.max(1e-4, chin.y - fHead.y);
                  const pitchRatio = Math.abs(((nose.y - fHead.y) / faceH) - 0.55);
                  const facing = rollDeg < 10 && yawRatio < 0.2 && pitchRatio < 0.18;
                  const nextPose: typeof poseState = facing ? "ok" : "off";
                  setPoseState((prev) => (prev === nextPose ? prev : nextPose));

                  // Lens guard: only meaningful when face is centered, facing,
                  // and at a reasonable distance — otherwise aspect ratio is
                  // dominated by pose, not optics.
                  const faceWidthPx = (maxX - minX) * vw;
                  const faceHeightPx = Math.max(1, (chin.y - fHead.y) * vh);
                  const faceAspect = faceHeightPx / faceWidthPx;
                  const lensSampleValid =
                    facing && facePctW >= 0.32 && facePctW <= 0.72;
                  if (lensSampleValid) {
                    if (faceAspect < 1.25) {
                      lensWideStreakRef.current += 1;
                      lensOkStreakRef.current = 0;
                    } else if (faceAspect > 1.35) {
                      lensOkStreakRef.current += 1;
                      lensWideStreakRef.current = 0;
                    }
                    if (lensWideStreakRef.current >= 4) {
                      setLensState((prev) => (prev === "wide" ? prev : "wide"));
                    } else if (lensOkStreakRef.current >= 3) {
                      setLensState((prev) => (prev === "ok" ? prev : "ok"));
                    }
                  }
                }
              } else {
                setDistanceState((prev) => (prev === "unknown" ? prev : "unknown"));
                setPoseState((prev) => (prev === "unknown" ? prev : "unknown"));
              }
            }
          } catch { /* noop */ }
          faceBusy = false;
        }
        lumRafRef.current = requestAnimationFrame(tick);
      };
      lumRafRef.current = requestAnimationFrame(tick);
    };

    start();
    return () => {
      cancelled = true;
      stopAll();
    };
  }, [onError, stopAll]);

  const lightingColor = lighting === "green" ? "#4ade80" : lighting === "yellow" ? "#facc15" : "#ef4444";
  const lightingLabel = lighting === "green" ? tFit(lang, "camera.lighting_good") : lighting === "yellow" ? tFit(lang, "camera.lighting_ok") : tFit(lang, "camera.lighting_dark");
  const cardColor =
    cardState === "ok" || cardOverride
      ? "#4ade80"
      : cardState === "misaligned"
        ? "#facc15"
        : "#ef4444";
  const cardLabel =
    cardOverride
      ? tFit(lang, "camera.card_confirmed")
      : cardState === "ok"
        ? tFit(lang, "camera.card_detected")
        : cardState === "misaligned"
          ? tFit(lang, "camera.card_rotate")
          : tFit(lang, "camera.card_place");
  const distanceColor =
    distanceState === "ok" ? "#4ade80" : distanceState === "unknown" ? "#facc15" : "#ef4444";
  const distanceLabel =
    distanceState === "too_close"
      ? tFit(lang, "camera.distance_too_close")
      : distanceState === "too_far"
        ? tFit(lang, "camera.distance_too_far")
        : distanceState === "ok"
          ? tFit(lang, "camera.distance_ok")
          : tFit(lang, "camera.distance_center");
  const showDistanceHint = distanceState === "too_close" || distanceState === "too_far";
  const poseColor = poseState === "ok" ? "#4ade80" : poseState === "off" ? "#ef4444" : "#facc15";
  const poseLabel = poseState === "ok" ? tFit(lang, "camera.pose_ok") : poseState === "off" ? tFit(lang, "camera.pose_off") : tFit(lang, "camera.pose_center");
  const showPoseHint = poseState === "off";
  const showLensHint = lensState === "wide";
  const lensColor = lensState === "wide" ? "#ef4444" : "#4ade80";
  const lensLabel = lensState === "wide"
    ? tFit(lang, "camera.lens_wide")
    : tFit(lang, "camera.lens_ok");
  const captureBlocked = !ready || busy || countdown !== null;

  // Haptic ping when all gates flip to "good" — tells the user "now" before
  // they have to read the screen. Only fires on the rising edge, mobile only.
  const allReady =
    (cardState === "ok" || cardOverride) &&
    distanceState === "ok" &&
    poseState === "ok" &&
    lighting !== "red";
  const allReadyPrevRef = useRef(false);
  useEffect(() => {
    if (!isMobile) return;
    if (allReady && !allReadyPrevRef.current) {
      try { navigator.vibrate?.(50); } catch { /* noop */ }
    }
    allReadyPrevRef.current = allReady;
  }, [allReady, isMobile]);

  // Short haptic ping when the card tilt enters the green zone (<2°).
  // Rising edge only — fires once per crossing, not continuously while level.
  const cardLevelOkPrevRef = useRef(false);
  useEffect(() => {
    if (!isMobile) return;
    const isLevel = cardTiltDeg !== null && Math.abs(cardTiltDeg) < 2;
    if (isLevel && !cardLevelOkPrevRef.current) {
      try { navigator.vibrate?.(25); } catch { /* noop */ }
    }
    cardLevelOkPrevRef.current = isLevel;
  }, [cardTiltDeg, isMobile]);

  // Auto-trigger: fire capture after 500ms of continuously stable "all green"
  // gates (card OK, distance OK, pose OK, lighting OK). This removes the need
  // for the user to hit the button while holding the card steady — a common
  // source of misalignment. Any gate flipping red cancels the pending trigger.
  const autoTriggerTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (autoTriggerTimerRef.current !== null) {
      window.clearTimeout(autoTriggerTimerRef.current);
      autoTriggerTimerRef.current = null;
    }
    if (!allReady) return;
    if (busy || stabilizing || countdown !== null || capturedRef.current) return;
    autoTriggerTimerRef.current = window.setTimeout(() => {
      autoTriggerTimerRef.current = null;
      performCapture();
    }, 500);
    return () => {
      if (autoTriggerTimerRef.current !== null) {
        window.clearTimeout(autoTriggerTimerRef.current);
        autoTriggerTimerRef.current = null;
      }
    };
  }, [allReady, busy, stabilizing, countdown, performCapture]);

  const levelColor =
    levelState === "ok"
      ? "#4ade80"
      : levelState === "off"
        ? "#ef4444"
        : "#facc15";
  const levelLabel =
    levelState === "ok"
      ? tFit(lang, "camera.level_ok")
      : levelState === "off"
        ? tFit(lang, "camera.level_off")
        : levelState === "needs-permission"
          ? tFit(lang, "camera.level_enable")
          : tFit(lang, "camera.level_unavailable");

  // ─── MOBILE: full-bleed camera with floating controls ───
  if (isMobile) {
    return (
      <div className="scan-mobile-shell">
        <div className="scan-mobile-camera">
          <video
            ref={videoRef}
            playsInline
            muted
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
              transform: "scaleX(-1)",
              background: "#000",
            }}
          />
          {/* Face oval guide */}
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
          >
            <defs>
              <mask id="ovalMask">
                <rect width="100" height="100" fill="white" />
                <ellipse cx="50" cy="48" rx="28" ry="38" fill="black" />
              </mask>
            </defs>
            <rect width="100" height="100" fill="rgba(0,0,0,0.35)" mask="url(#ovalMask)" />
            <ellipse cx="50" cy="48" rx="28" ry="38" fill="none" stroke={GOLD} strokeWidth="0.4" strokeDasharray="1.5 1.5" opacity="0.9" />

            {/* Card-on-forehead frame: rectangle in the upper forehead band.
                Stroke color reflects live card-detection state (green/yellow/red). */}
            <rect
              x="36" y="14" width="28" height="9"
              rx="1.2" ry="1.2"
              fill="none"
              stroke={cardColor}
              strokeWidth="0.5"
              strokeDasharray="2 1.2"
              opacity="0.85"
            />

            {/* Ear-height guide lines: dashed gold ticks at temple height
                (roughly the eye/ear line of the oval guide). Helps users
                center the face vertically so eyes sit on the eye-line. */}
            <line x1="14" y1="46" x2="22.5" y2="46" stroke={GOLD} strokeWidth="0.35" strokeDasharray="1 1" opacity="0.7" />
            <line x1="77.5" y1="46" x2="86" y2="46" stroke={GOLD} strokeWidth="0.35" strokeDasharray="1 1" opacity="0.7" />
          </svg>

          {/* Hot/cold distance strip: vertical pill on the right edge.
              Three zones — too close (top, red), ideal (middle, green),
              too far (bottom, blue). Indicator dot slides to match state. */}
          <div
            aria-hidden
            style={{
              position: "absolute",
              right: 12,
              top: "50%",
              transform: "translateY(-50%)",
              width: 10,
              height: 140,
              borderRadius: 999,
              background: "linear-gradient(to bottom, rgba(239,68,68,0.55) 0%, rgba(239,68,68,0.55) 28%, rgba(74,222,128,0.6) 38%, rgba(74,222,128,0.6) 62%, rgba(96,165,250,0.55) 72%, rgba(96,165,250,0.55) 100%)",
              border: "1px solid rgba(255,255,255,0.18)",
              boxShadow: "0 4px 12px rgba(0,0,0,0.35)",
              pointerEvents: "none",
              zIndex: 4,
            }}
          >
            <span
              style={{
                position: "absolute",
                left: "50%",
                top:
                  distanceState === "too_close"
                    ? "14%"
                    : distanceState === "too_far"
                      ? "86%"
                      : distanceState === "ok"
                        ? "50%"
                        : "50%",
                width: 16,
                height: 16,
                borderRadius: "50%",
                background: distanceColor,
                border: "2px solid rgba(0,0,0,0.6)",
                boxShadow: `0 0 8px ${distanceColor}`,
                transform: "translate(-50%, -50%)",
                transition: "top 160ms ease, background 200ms ease",
                opacity: distanceState === "unknown" ? 0.45 : 1,
              }}
            />
          </div>

          {/* Status pills moved to thumb zone above the shutter for one-handed use. */}

          {/* Bubble level: horizontal line with a dot that slides as the phone rolls.
              Only render when we have a live reading. */}
          {levelState !== "unsupported" && levelState !== "needs-permission" && levelRoll !== null && (
            <div
              aria-hidden
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                width: "55%",
                maxWidth: 260,
                pointerEvents: "none",
                zIndex: 4,
              }}
            >
              <div style={{ position: "relative", height: 2, background: "rgba(255,255,255,0.35)", borderRadius: 2 }}>
                {/* centre tick */}
                <span style={{ position: "absolute", left: "50%", top: -6, width: 2, height: 14, background: "rgba(255,255,255,0.55)", transform: "translateX(-50%)" }} />
                {/* bubble — clamp to ±25° for display */}
                <span
                  style={{
                    position: "absolute",
                    top: "50%",
                    left: `${50 + Math.max(-25, Math.min(25, levelRoll)) * 2}%`,
                    width: 14,
                    height: 14,
                    borderRadius: "50%",
                    background: levelColor,
                    border: "2px solid rgba(0,0,0,0.55)",
                    boxShadow: `0 0 8px ${levelColor}`,
                    transform: "translate(-50%, -50%)",
                    transition: "left 80ms linear, background 200ms ease",
                  }}
                />
              </div>
            </div>
          )}

          {/* Card bubble level: small horizontal track positioned just below
              the card-on-forehead frame (rect at ~14-23% Y of the overlay).
              The dot reflects the live tilt of the detected card top-edge
              (not the phone gyroscope). Goes green within ±2°, amber 2–6°,
              red beyond. Dim placeholder when no card edge detected yet. */}
          <div
            aria-hidden
            style={{
              position: "absolute",
              left: "50%",
              top: "26%",
              transform: "translate(-50%, 0)",
              width: "28%",
              maxWidth: 160,
              pointerEvents: "none",
              zIndex: 4,
            }}
          >
            <div
              style={{
                position: "relative",
                height: 2,
                background: "rgba(255,255,255,0.28)",
                borderRadius: 2,
              }}
            >
              <span style={{ position: "absolute", left: "50%", top: -5, width: 2, height: 12, background: "rgba(255,255,255,0.55)", transform: "translateX(-50%)" }} />
              {(() => {
                const tilt = cardTiltDeg;
                const hasTilt = tilt !== null && Number.isFinite(tilt);
                const abs = hasTilt ? Math.abs(tilt as number) : 0;
                const color = !hasTilt
                  ? "rgba(255,255,255,0.5)"
                  : abs < 2 ? "#4ade80" : abs < 6 ? "#facc15" : "#ef4444";
                const left = hasTilt
                  ? 50 + Math.max(-15, Math.min(15, tilt as number)) * (50 / 15)
                  : 50;
                return (
                  <span
                    style={{
                      position: "absolute",
                      top: "50%",
                      left: `${left}%`,
                      width: 12,
                      height: 12,
                      borderRadius: "50%",
                      background: color,
                      border: "2px solid rgba(0,0,0,0.55)",
                      boxShadow: hasTilt ? `0 0 6px ${color}` : "none",
                      transform: "translate(-50%, -50%)",
                      transition: "left 100ms linear, background 200ms ease",
                      opacity: hasTilt ? 1 : 0.6,
                    }}
                  />
                );
              })()}
            </div>
          </div>


          {showCardOverride && !cardOverride && (
            <button
              type="button"
              onClick={() => { setCardOverride(true); setShowCardOverride(false); }}
              style={{
                position: "absolute",
                bottom: 24,
                left: "50%",
                transform: "translateX(-50%)",
                padding: "10px 16px",
                borderRadius: 999,
                background: "rgba(0,0,0,0.78)",
                color: "#fff",
                border: `1px solid ${GOLD}`,
                fontFamily: "Barlow, sans-serif",
                fontSize: "0.72rem",
                letterSpacing: "0.14em",
                textTransform: "uppercase",
                zIndex: 5,
              }}
            >
              {tFit(lang, "camera.card_override_mobile")}
            </button>
          )}

          {countdown !== null && (
            <div className="scan-mobile-countdown" aria-live="assertive">{countdown}</div>
          )}

        </div>

        <div className="scan-mobile-controls">
          {/* Status row sits in the thumb zone right above the shutter so
              the user can read it without reaching the top of the screen. */}
          <div className="scan-status-row" aria-live="polite">
            <span className="scan-status-chip">
              <span className="scan-status-dot" style={{ background: lightingColor, boxShadow: `0 0 6px ${lightingColor}` }} />
              {lightingLabel}
            </span>
            <span className="scan-status-chip" style={{ borderColor: cardColor }}>
              <span className="scan-status-dot" style={{ background: cardColor, boxShadow: `0 0 6px ${cardColor}` }} />
              {cardLabel}
            </span>
            {showDistanceHint && (
              <span className="scan-status-chip" style={{ borderColor: distanceColor }}>
                <span className="scan-status-dot" style={{ background: distanceColor, boxShadow: `0 0 6px ${distanceColor}` }} />
                {distanceLabel}
              </span>
            )}
            {showPoseHint && (
              <span className="scan-status-chip" style={{ borderColor: poseColor }}>
                <span className="scan-status-dot" style={{ background: poseColor, boxShadow: `0 0 6px ${poseColor}` }} />
                {poseLabel}
              </span>
            )}
            {showLensHint && (
              <span className="scan-status-chip" style={{ borderColor: lensColor }}>
                <span className="scan-status-dot" style={{ background: lensColor, boxShadow: `0 0 6px ${lensColor}` }} />
                {lensLabel}
              </span>
            )}
            {levelState !== "unsupported" && levelState !== "needs-permission" && (
              <span className="scan-status-chip" style={{ borderColor: levelColor }}>
                <span className="scan-status-dot" style={{ background: levelColor, boxShadow: `0 0 6px ${levelColor}` }} />
                {levelLabel}
              </span>
            )}
          </div>

          {stabilizing && (
            <div className="scan-stabilize-bar" role="status" aria-live="polite">
              <div className="scan-stabilize-head">
                <span>{tFit(lang, "camera.measuring")}</span>
                <span style={{ color: GOLD, fontVariantNumeric: "tabular-nums" }}>{stabilizeValid}/{STABILIZE_MIN_VALID}</span>
              </div>
              <div className="scan-stabilize-track">
                <div className="scan-stabilize-fill" style={{ width: `${Math.round(stabilizeProgress)}%` }} />
              </div>
              <div className="scan-diag" aria-live="polite">
                <div className="scan-diag-reason">{scanDiag.lastReason}</div>
                <div className="scan-diag-grid">
                  <span>Yaw <b>{scanDiag.lastYawDeg !== null ? `${scanDiag.lastYawDeg.toFixed(0)}°` : "—"}</b></span>
                  <span>Pitch <b>{scanDiag.lastPitchDeg !== null ? `${scanDiag.lastPitchDeg.toFixed(0)}°` : "—"}</b></span>
                  <span>Roll <b>{scanDiag.lastRollDeg !== null ? `${scanDiag.lastRollDeg.toFixed(0)}°` : "—"}</b></span>
                  <span>Card <b>{scanDiag.lastCardConf !== null ? `${Math.round(scanDiag.lastCardConf * 100)}%` : "—"}</b></span>
                </div>
                <div className="scan-diag-grid">
                  <span>Frames <b>{scanDiag.total}</b></span>
                  <span style={{ color: "#7CFFB2" }}>OK <b>{scanDiag.valid}</b></span>
                  <span>No face <b>{scanDiag.noFace}</b></span>
                  <span>Pose <b>{scanDiag.poseOff}</b></span>
                  <span>Card <b>{scanDiag.cardLow}</b></span>
                  <span>Range <b>{scanDiag.measErr}</b></span>
                </div>
              </div>
            </div>
          )}

          <button
            type="button"
            className="scan-shutter"
            aria-label={countdown !== null ? tFit(lang, "camera.aria_capturing", { n: countdown }) : tFit(lang, "camera.aria_capture")}
            onClick={performCapture}
            disabled={captureBlocked}
            style={{
              width: 96,
              height: 96,
              minWidth: 96,
              minHeight: 96,
              borderRadius: "50%",
              border: `3px solid ${GOLD}`,
              background: "rgba(0,0,0,0.42)",
              boxShadow: "0 0 0 1px rgba(255,255,255,0.12), 0 12px 28px rgba(0,0,0,0.42)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              alignSelf: "center",
              position: "relative",
              zIndex: 6,
              flex: "0 0 auto",
              visibility: "visible",
              opacity: captureBlocked ? 0.45 : 1,
            }}
          >
            <span
              className="scan-shutter-inner"
              style={{
                display: "block",
                width: 72,
                height: 72,
                borderRadius: "50%",
                background: GOLD,
                boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 0 18px rgba(202,164,73,0.38)",
              }}
            />
          </button>
          <div className="scan-mobile-secondary">
            <button type="button" onClick={countdown !== null ? cancelTimer : startTimer} disabled={!ready || busy}>
              {countdown !== null ? tFit(lang, "camera.timer_cancel") : tFit(lang, "camera.timer_start_mobile")}
            </button>
            
          </div>
        </div>
      </div>
    );
  }

  // ─── DESKTOP: contained 4/3 viewport ───
  return (
    <div className="flex flex-col gap-5">
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        {[1, 2, 3, 4].map((n) => (
          <span
            key={n}
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: n <= 2 ? GOLD : "rgba(255,255,255,0.18)",
              display: "inline-block",
            }}
          />
        ))}
        <span style={{ marginLeft: 10, color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.7rem", letterSpacing: "0.18em", textTransform: "uppercase" }}>
          {tFit(lang, "camera.step_label")}
        </span>
      </div>

      <div
        className="scan-camera"
        style={{
          position: "relative",
          width: "100%",
          aspectRatio: "4/3",
          background: "#000",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <video
          ref={videoRef}
          playsInline
          muted
          style={{ width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)" }}
        />
        {/* Oval guide */}
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
        >
          <defs>
            <mask id="ovalMaskDesk">
              <rect width="100" height="100" fill="white" />
              <ellipse cx="50" cy="50" rx="26" ry="40" fill="black" />
            </mask>
          </defs>
          <rect width="100" height="100" fill="rgba(0,0,0,0.35)" mask="url(#ovalMaskDesk)" />
          <ellipse cx="50" cy="50" rx="26" ry="40" fill="none" stroke={GOLD} strokeWidth="0.3" strokeDasharray="1.5 1.5" opacity="0.85" />
        </svg>

        <div
          aria-hidden
          style={{
            position: "absolute",
            top: 12,
            right: 12,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "5px 10px",
            borderRadius: 999,
            background: "rgba(0,0,0,0.55)",
            border: "1px solid rgba(255,255,255,0.12)",
            color: "rgba(255,255,255,0.85)",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.7rem",
            letterSpacing: "0.14em",
            textTransform: "uppercase",
          }}
        >
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: lightingColor, boxShadow: `0 0 6px ${lightingColor}` }} />
          {lightingLabel}
        </div>

        <div
          aria-hidden
          style={{
            position: "absolute",
            top: 12,
            left: 12,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "5px 10px",
            borderRadius: 999,
            background: "rgba(0,0,0,0.55)",
            border: `1px solid ${cardColor}`,
            color: "rgba(255,255,255,0.9)",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.7rem",
            letterSpacing: "0.14em",
            textTransform: "uppercase",
          }}
        >
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: cardColor, boxShadow: `0 0 6px ${cardColor}` }} />
          {cardLabel}
        </div>

        {showDistanceHint && (
          <div
            aria-live="polite"
            style={{
              position: "absolute",
              bottom: 12,
              left: "50%",
              transform: "translateX(-50%)",
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 12px",
              borderRadius: 999,
              background: "rgba(0,0,0,0.7)",
              border: `1px solid ${distanceColor}`,
              color: "rgba(255,255,255,0.95)",
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              zIndex: 4,
            }}
          >
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: distanceColor, boxShadow: `0 0 6px ${distanceColor}` }} />
            {distanceLabel}
          </div>
        )}

        {showPoseHint && (
          <div
            aria-live="polite"
            style={{
              position: "absolute",
              bottom: showDistanceHint ? 48 : 12,
              left: "50%",
              transform: "translateX(-50%)",
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 12px",
              borderRadius: 999,
              background: "rgba(0,0,0,0.7)",
              border: `1px solid ${poseColor}`,
              color: "rgba(255,255,255,0.95)",
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              zIndex: 4,
            }}
          >
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: poseColor, boxShadow: `0 0 6px ${poseColor}` }} />
            {poseLabel}
          </div>
        )}

        {showCardOverride && !cardOverride && (
          <button
            type="button"
            onClick={() => { setCardOverride(true); setShowCardOverride(false); }}
            style={{
              position: "absolute",
              top: 50,
              left: 12,
              padding: "8px 12px",
              borderRadius: 6,
              background: "rgba(0,0,0,0.78)",
              color: "#fff",
              border: `1px solid ${GOLD}`,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.7rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              cursor: "pointer",
              zIndex: 5,
            }}
          >
            {tFit(lang, "camera.card_override_desktop")}
          </button>
        )}


        {countdown !== null && (
          <div
            aria-live="assertive"
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontFamily: "Cormorant Garamond, serif",
              fontSize: "8rem",
              fontWeight: 300,
              color: GOLD,
              textShadow: "0 4px 24px rgba(0,0,0,0.6)",
              pointerEvents: "none",
            }}
          >
            {countdown}
          </div>
        )}
      </div>

      <figure
        className="scan-like-this"
        style={{
          display: "flex",
          gap: 14,
          alignItems: "stretch",
          margin: 0,
          padding: 12,
          border: `1px solid rgba(202,164,73,0.35)`,
          background: "rgba(201,168,76,0.06)",
          borderRadius: 6,
        }}
      >
        <img
          src={fitScanTip}
          width={96}
          height={144}
          decoding="async"
          alt="Example: credit card laid flat and horizontal on the forehead"
          loading="lazy"
          style={{ width: 96, height: 144, objectFit: "cover", borderRadius: 4, flexShrink: 0, background: "#000" }}
        />
        <figcaption style={{ fontFamily: "Barlow, sans-serif", fontSize: "0.82rem", lineHeight: 1.5, color: "rgba(255,255,255,0.78)" }}>
          <strong style={{ display: "block", color: GOLD, fontWeight: 500, letterSpacing: "0.08em", textTransform: "uppercase", fontSize: "0.7rem", marginBottom: 4 }}>
            {tFit(lang, "camera.like_this")}
          </strong>
          {tFit(lang, "camera.like_this_body")}
        </figcaption>
      </figure>

      {isMobile && (
        <aside
          aria-label={tFit(lang, "camera.lens_tip_title")}
          style={{
            display: "flex",
            gap: 10,
            alignItems: "flex-start",
            padding: "10px 12px",
            border: showLensHint
              ? `1px solid rgba(239,68,68,0.55)`
              : `1px solid rgba(255,255,255,0.12)`,
            background: showLensHint
              ? "rgba(239,68,68,0.08)"
              : "rgba(255,255,255,0.03)",
            borderRadius: 6,
            fontFamily: "Barlow, sans-serif",
          }}
        >
          <span aria-hidden style={{ fontSize: "1rem", lineHeight: 1, marginTop: 1 }}>📷</span>
          <div style={{ fontSize: "0.78rem", lineHeight: 1.5, color: "rgba(255,255,255,0.82)" }}>
            <strong style={{ display: "block", color: showLensHint ? "#fca5a5" : GOLD, fontWeight: 500, letterSpacing: "0.08em", textTransform: "uppercase", fontSize: "0.75rem", marginBottom: 3 }}>
              {showLensHint ? tFit(lang, "camera.lens_tip_warn") : tFit(lang, "camera.lens_tip_title")}
            </strong>
            {tFit(lang, "camera.lens_tip_body")}
          </div>
        </aside>
      )}

      <p style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", textAlign: "center", margin: 0 }}>
        {deviceTip}
      </p>

      <div className="flex flex-col gap-3">
        {stabilizing && (
          <div
            role="status"
            aria-live="polite"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "12px 14px",
              border: `1px solid ${GOLD}`,
              borderRadius: 8,
              background: "rgba(202,164,73,0.08)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                fontFamily: "Barlow, sans-serif",
                fontSize: "0.78rem",
                color: "#fff",
                letterSpacing: "0.04em",
              }}
            >
              <span>
                {tFit(lang, "camera.measuring")}
                {autoRetryAttempt > 0 ? ` · retry ${autoRetryAttempt}/${MAX_AUTO_RETRIES}` : ""}
              </span>
              <span style={{ color: GOLD, fontVariantNumeric: "tabular-nums" }}>
                {stabilizeValid}/{STABILIZE_MIN_VALID}
              </span>
            </div>
            <div
              aria-hidden
              style={{
                width: "100%",
                height: 6,
                borderRadius: 999,
                background: "rgba(255,255,255,0.12)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${Math.round(stabilizeProgress)}%`,
                  height: "100%",
                  background: GOLD,
                  transition: "width 120ms linear",
                }}
              />
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                fontFamily: "Barlow, sans-serif",
                fontSize: "0.72rem",
                color: "rgba(255,255,255,0.85)",
              }}
            >
              <div style={{ color: GOLD }}>{scanDiag.lastReason}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px" }}>
                <span>Yaw <b>{scanDiag.lastYawDeg !== null ? `${scanDiag.lastYawDeg.toFixed(0)}°` : "—"}</b></span>
                <span>Pitch <b>{scanDiag.lastPitchDeg !== null ? `${scanDiag.lastPitchDeg.toFixed(0)}°` : "—"}</b></span>
                <span>Roll <b>{scanDiag.lastRollDeg !== null ? `${scanDiag.lastRollDeg.toFixed(0)}°` : "—"}</b></span>
                <span>Card <b>{scanDiag.lastCardConf !== null ? `${Math.round(scanDiag.lastCardConf * 100)}%` : "—"}</b></span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", opacity: 0.85 }}>
                <span>Frames <b>{scanDiag.total}</b></span>
                <span style={{ color: "#7CFFB2" }}>OK <b>{scanDiag.valid}</b></span>
                <span>No face <b>{scanDiag.noFace}</b></span>
                <span>Pose <b>{scanDiag.poseOff}</b></span>
                <span>Card <b>{scanDiag.cardLow}</b></span>
                <span>Range <b>{scanDiag.measErr}</b></span>
              </div>
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={performCapture}
          disabled={captureBlocked}
          style={{
            background: captureBlocked ? "rgba(202,164,73,0.3)" : GOLD,
            color: BG,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 500,
            fontSize: "0.78rem",
            padding: "18px 28px",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            border: "none",
            cursor: captureBlocked ? "not-allowed" : "pointer",
            height: 52,
          }}
        >
          {stabilizing
            ? tFit(lang, "camera.btn_measuring", { pct: Math.round(stabilizeProgress) })
            : busy
              ? tFit(lang, "camera.btn_analyzing")
                : countdown !== null
                  ? tFit(lang, "camera.btn_capturing", { n: countdown })
                  : tFit(lang, "camera.btn_capture")}
        </button>
        <button
          type="button"
          onClick={countdown !== null ? cancelTimer : startTimer}
          disabled={!ready || busy}
          style={{
            background: "transparent",
            border: "1px solid hsl(var(--border))",
            color: "hsl(var(--cream-dim))",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.72rem",
            padding: "12px 0",
            letterSpacing: "0.18em",
            textTransform: "uppercase",
            cursor: !ready || busy ? "not-allowed" : "pointer",
          }}
        >
          {countdown !== null ? tFit(lang, "camera.timer_cancel") : tFit(lang, "camera.timer_start_desktop")}
        </button>
      </div>

      <details
        className="scan-tips-accordion"
        open={tipsOpen}
        onToggle={(e) => setTipsOpen((e.target as HTMLDetailsElement).open)}
        style={{
          border: "1px solid hsl(var(--border))",
          borderRadius: 6,
          padding: "12px 14px",
          color: "hsl(var(--cream-dim))",
          fontFamily: "Barlow, sans-serif",
          fontSize: "0.85rem",
        }}
      >
        <summary style={{ cursor: "pointer", color: GOLD, letterSpacing: "0.1em", textTransform: "uppercase", fontSize: "0.72rem" }}>
          {tFit(lang, "camera.tips_heading")}
        </summary>
        <ul style={{ marginTop: 10, lineHeight: 1.6, paddingLeft: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
          {[
            tFit(lang, "camera.tip1"),
            tFit(lang, "camera.tip2"),
            tFit(lang, "camera.tip3"),
            tFit(lang, "camera.tip4"),
            tFit(lang, "camera.tip5"),
            tFit(lang, "camera.tip6"),
          ].map((t) => (
            <li key={t} style={{ display: "flex", gap: 8 }}>
              <span style={{ color: GOLD, flexShrink: 0 }}>•</span>
              <span>{t}</span>
            </li>
          ))}
        </ul>
      </details>

      <Link
        to={hrefFor("fit", lang)}
        style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.75rem", textAlign: "center", textDecoration: "none" }}
      >
        {tFit(lang, "camera.manual_link")}
      </Link>
    </div>
  );
}

/* ─────────────── Annotate ─────────────── */

interface AnnotateStepProps {
  frame: CapturedFrame;
  onCalculate: (cardCorners: [Point, Point], faceEdges: [Point, Point]) => void;
  onRetake: () => void;
  fallbackReason?: "no_edge" | "validation" | null;
  initialCard?: [Point, Point] | null;
  initialFace?: [Point, Point] | null;
  lang: Lang;
}

function AnnotateStep({ frame, onCalculate, onRetake, fallbackReason = null, initialCard = null, initialFace = null, lang }: AnnotateStepProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [cardCorners, setCardCorners] = useState<Point[]>(initialCard ? [initialCard[0], initialCard[1]] : []);
  const [faceEdges, setFaceEdges] = useState<Point[]>(initialFace ? [initialFace[0], initialFace[1]] : []);
  const [displaySize, setDisplaySize] = useState({ w: 0, h: 0 });
  const draggingRef = useRef<number | null>(null);
  const HINT_KEY = "woolet_scan_drag_hint_seen";
  const [showDragHint, setShowDragHint] = useState(false);
  const [hintDismissed, setHintDismissed] = useState(false);
  // Zoom & pan for precise dot adjustment after capture.
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panStartRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const ZOOM_STEPS = [1, 1.5, 2, 3, 4] as const;

  const clampPan = useCallback((p: { x: number; y: number }, z: number) => {
    const vp = viewportRef.current;
    const wrap = wrapperRef.current;
    if (!vp || !wrap) return p;
    const vRect = vp.getBoundingClientRect();
    // Wrapper's untransformed size matches its layout (object-fit: cover fills it)
    const w = wrap.clientWidth * z;
    const h = wrap.clientHeight * z;
    // Allowed pan range so the scaled wrapper still covers the viewport (no empty space)
    const baseLeft = (vRect.width - wrap.clientWidth) / 2;
    const baseTop = (vRect.height - wrap.clientHeight) / 2;
    // With transformOrigin 0 0 and translate-then-scale, painted left = baseLeft + pan.x
    // and painted right = baseLeft + pan.x + w. We want painted left <= 0 and painted right >= vRect.width
    // when z>1; when z===1, lock pan to 0.
    if (z <= 1) return { x: 0, y: 0 };
    const minX = vRect.width - baseLeft - w;
    const maxX = -baseLeft;
    const minY = vRect.height - baseTop - h;
    const maxY = -baseTop;
    return {
      x: Math.min(maxX, Math.max(minX, p.x)),
      y: Math.min(maxY, Math.max(minY, p.y)),
    };
  }, []);

  const changeZoom = useCallback((next: number) => {
    setZoom((cur) => {
      const z = Math.max(1, Math.min(4, next));
      if (z === cur) return cur;
      // Re-center around the bounding box of placed points so user immediately
      // sees what they're adjusting.
      setPan((p) => clampPan(p, z));
      return z;
    });
  }, [clampPan]);

  const dismissHint = useCallback(() => {
    setShowDragHint(false);
    setHintDismissed(true);
    try { localStorage.setItem(HINT_KEY, "1"); } catch { /* noop */ }
  }, []);

  // Show one-time hint the moment both corners are placed
  useEffect(() => {
    if (cardCorners.length !== 2 || hintDismissed) return;
    let seen = false;
    try { seen = localStorage.getItem(HINT_KEY) === "1"; } catch { /* noop */ }
    if (seen) return;
    setShowDragHint(true);
    const t = window.setTimeout(() => setShowDragHint(false), 4500);
    return () => window.clearTimeout(t);
  }, [cardCorners.length, hintDismissed]);

  // Auto-dismiss as soon as the user actually drags
  useEffect(() => {
    if (!showDragHint) return;
    if (draggingRef.current !== null) dismissHint();
  }, [showDragHint, dismissHint, cardCorners]);

  useEffect(() => {
    const update = () => {
      const el = wrapperRef.current;
      if (!el) return;
      setDisplaySize({ w: el.clientWidth, h: el.clientHeight });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Lock page scroll while annotating so dragging dots on mobile does not move the page.
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    const prevOverscroll = document.body.style.overscrollBehavior;
    document.body.style.overflow = "hidden";
    document.body.style.overscrollBehavior = "none";
    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.overscrollBehavior = prevOverscroll;
    };
  }, []);

  const eventToNative = (clientX: number, clientY: number) => {
    const el = wrapperRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const xDisplay = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const yDisplay = Math.max(0, Math.min(rect.height, clientY - rect.top));
    // Image is mirrored (scaleX(-1)) so flip X back to native frame coords
    const xNativeMirrored = (xDisplay / rect.width) * frame.width;
    const xNative = frame.width - xNativeMirrored;
    const yNative = (yDisplay / rect.height) * frame.height;
    return { x: xNative, y: yNative };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== null) return;
    // When zoomed in, dragging the background pans the image instead of
    // placing a new point. Lets the user fine-tune dots that are already placed.
    if (zoom > 1) {
      panStartRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      return;
    }
    const p = eventToNative(e.clientX, e.clientY);
    if (!p) return;
    if (cardCorners.length < 2) {
      setCardCorners((c) => [...c, p]);
      return;
    }
    if (faceEdges.length < 2) {
      setFaceEdges((c) => [...c, p]);
    }
  };

  const startDrag = (idx: number) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    draggingRef.current = idx;
    (e.target as Element).setPointerCapture?.(e.pointerId);
  };

  const handleDotMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // Panning takes priority over dot dragging
    if (panStartRef.current) {
      const ps = panStartRef.current;
      const next = clampPan({ x: ps.px + (e.clientX - ps.x), y: ps.py + (e.clientY - ps.y) }, zoom);
      setPan(next);
      return;
    }
    const idx = draggingRef.current;
    if (idx === null) return;
    e.stopPropagation();
    const p = eventToNative(e.clientX, e.clientY);
    if (!p) return;
    if (idx < 2) {
      setCardCorners((cs) => cs.map((c, i) => (i === idx ? p : c)));
      return;
    }
    setFaceEdges((cs) => cs.map((c, i) => (i === idx - 2 ? p : c)));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panStartRef.current) {
      panStartRef.current = null;
      try { (e.currentTarget as Element).releasePointerCapture?.(e.pointerId); } catch { /* noop */ }
      return;
    }
    if (draggingRef.current === null) return;
    e.stopPropagation();
    try { (e.target as Element).releasePointerCapture?.(e.pointerId); } catch { /* noop */ }
    draggingRef.current = null;
  };

  const reset = () => {
    setCardCorners([]);
    setFaceEdges([]);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const cardPxNative =
    cardCorners.length === 2 ? Math.hypot(cardCorners[1].x - cardCorners[0].x, cardCorners[1].y - cardCorners[0].y) : 0;


  const scaleX = displaySize.w ? displaySize.w / frame.width : 1;
  const scaleY = displaySize.h ? displaySize.h / frame.height : 1;
  const totalPoints = cardCorners.length + faceEdges.length;
  const allPoints = [...cardCorners, ...faceEdges];

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: BG,
        zIndex: 50,
        display: "flex",
        flexDirection: "column",
        overscrollBehavior: "none",
      }}
    >
      {/* Minimal top bar */}
      <div
        style={{
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "calc(env(safe-area-inset-top, 0px) + 10px) 14px 10px",
          background: "rgba(8,8,7,0.92)",
          borderBottom: "1px solid rgba(255,255,255,0.06)",
        }}
      >
        <button
          onClick={onRetake}
          style={{
            background: "transparent",
            border: "none",
            color: MUTED,
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.72rem",
            letterSpacing: "0.18em",
            textTransform: "uppercase",
            cursor: "pointer",
            padding: "6px 8px",
          }}
        >
          {tFit(lang, "annotate.retake")}
        </button>
        <span
          style={{
            color: "#f0ece4",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.72rem",
            letterSpacing: "0.18em",
            textTransform: "uppercase",
          }}
        >
          {cardCorners.length < 2
            ? tFit(lang, "annotate.step_card", { n: cardCorners.length })
            : faceEdges.length < 2
              ? tFit(lang, "annotate.step_face", { n: faceEdges.length })
              : tFit(lang, "annotate.all_placed")}
        </span>
        {totalPoints > 0 ? (
          <button
            onClick={reset}
            style={{
              background: "transparent",
              border: "none",
              color: GOLD,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.18em",
              textTransform: "uppercase",
              cursor: "pointer",
              padding: "6px 8px",
            }}
          >
            {tFit(lang, "annotate.reset")}
          </button>
        ) : (
          <span style={{ width: 56 }} />
        )}
      </div>

      {fallbackReason && totalPoints === 0 && (
        <div
          role="status"
          style={{
            flexShrink: 0,
            padding: "10px 14px",
            background: "rgba(56, 38, 0, 0.55)",
            borderBottom: "1px solid rgba(250,204,21,0.45)",
            color: "rgba(255,255,255,0.86)",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.82rem",
            lineHeight: 1.4,
          }}
        >
          {tFit(lang, "annotate.fallback_hint")}
        </div>
      )}

      {/* Frozen image area */}
      <div
        ref={viewportRef}
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#000",
          overflow: "hidden",
          position: "relative",
        }}
      >
        <div
          ref={wrapperRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handleDotMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          style={{
            position: "relative",
            maxWidth: "100%",
            maxHeight: "100%",
            aspectRatio: `${frame.width} / ${frame.height}`,
            width: displaySize.h
              ? `min(100%, ${(frame.width / frame.height) * 100}vh)`
              : "100%",
            height: "auto",
            cursor: zoom > 1 ? "grab" : totalPoints < 4 ? "crosshair" : "default",
            background: "#000",
            touchAction: "none",
            overflow: "hidden",
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "0 0",
            willChange: "transform",
          }}
        >
          <img
            src={frame.dataUrl}
            alt={tFit(lang, "annotate.alt_captured")}
            style={{ width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)", display: "block", pointerEvents: "none" }}
          />
          {cardCorners.length === 2 && (
            <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
              <line
                x1={(frame.width - cardCorners[0].x) * scaleX}
                y1={cardCorners[0].y * scaleY}
                x2={(frame.width - cardCorners[1].x) * scaleX}
                y2={cardCorners[1].y * scaleY}
                stroke={GOLD}
                strokeWidth={2}
              />
              {faceEdges.length === 2 && (
                <line
                  x1={(frame.width - faceEdges[0].x) * scaleX}
                  y1={faceEdges[0].y * scaleY}
                  x2={(frame.width - faceEdges[1].x) * scaleX}
                  y2={faceEdges[1].y * scaleY}
                  stroke="rgba(240,236,228,0.85)"
                  strokeWidth={2}
                  strokeDasharray="6 6"
                />
              )}
            </svg>
          )}
          {allPoints.map((c, i) => {
            const isCardPoint = i < 2;
            const label = isCardPoint ? `${tFit(lang, "annotate.card_corner")} ${i + 1}` : `${tFit(lang, "annotate.face_edge")} ${i - 1}`;
            return (
              <div
                key={i}
                onPointerDown={startDrag(i)}
                onPointerMove={handleDotMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                role="slider"
                aria-label={`${label} — ${tFit(lang, "annotate.aria_adjust")}`}
                style={{
                  position: "absolute",
                  left: (frame.width - c.x) * scaleX - 14,
                  top: c.y * scaleY - 14,
                  width: 28,
                  height: 28,
                  borderRadius: "50%",
                  background: "transparent",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "grab",
                  touchAction: "none",
                }}
              >
                <span
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: "50%",
                    background: isCardPoint ? GOLD : "#f0ece4",
                    boxShadow: isCardPoint
                      ? `0 0 0 5px rgba(202,164,73,0.22), 0 0 0 1px rgba(0,0,0,0.4)`
                      : `0 0 0 5px rgba(240,236,228,0.18), 0 0 0 1px rgba(0,0,0,0.4)`,
                    display: "block",
                  }}
                />
              </div>
            );
          })}
          {showDragHint && (
            <div
              onPointerDown={(e) => { e.stopPropagation(); dismissHint(); }}
              style={{
                position: "absolute",
                left: "50%",
                bottom: 16,
                transform: "translateX(-50%)",
                background: "rgba(8,8,7,0.92)",
                color: "#f0ece4",
                border: `1px solid ${GOLD}`,
                padding: "10px 14px",
                borderRadius: 999,
                fontFamily: "Barlow, sans-serif",
                fontSize: "0.78rem",
                fontWeight: 400,
                letterSpacing: "0.04em",
                display: "flex",
                alignItems: "center",
                gap: 10,
                boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
                maxWidth: "90%",
                cursor: "pointer",
                zIndex: 5,
              }}
            >
              <span>{tFit(lang, "annotate.drag_hint")}</span>
            </div>
          )}
        </div>
        {/* Zoom controls (screen-space; outside transformed wrapper) */}
        <div
          style={{
            position: "absolute",
            right: 12,
            bottom: 12,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            zIndex: 6,
          }}
        >
          <button
            type="button"
            aria-label={tFit(lang, "annotate.zoom_in")}
            onPointerDown={(e) => { e.stopPropagation(); }}
            onClick={(e) => {
              e.stopPropagation();
              const i = ZOOM_STEPS.findIndex((z) => z >= zoom);
              const next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, (i < 0 ? 0 : i) + 1)];
              changeZoom(next);
            }}
            disabled={zoom >= 4}
            style={{
              width: 44, height: 44, borderRadius: 22,
              background: "rgba(8,8,7,0.85)",
              color: "#f0ece4",
              border: `1px solid ${GOLD}`,
              fontSize: 22, fontFamily: "Barlow, sans-serif",
              cursor: zoom >= 4 ? "not-allowed" : "pointer",
              opacity: zoom >= 4 ? 0.5 : 1,
              lineHeight: 1,
            }}
          >+</button>
          <div
            style={{
              minWidth: 44, height: 26, borderRadius: 13,
              background: "rgba(8,8,7,0.85)",
              color: "#f0ece4",
              border: "1px solid rgba(255,255,255,0.15)",
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.7rem",
              letterSpacing: "0.06em",
              display: "flex", alignItems: "center", justifyContent: "center",
              padding: "0 6px",
            }}
            aria-live="polite"
          >{Math.round(zoom * 100)}%</div>
          <button
            type="button"
            aria-label={tFit(lang, "annotate.zoom_out")}
            onPointerDown={(e) => { e.stopPropagation(); }}
            onClick={(e) => {
              e.stopPropagation();
              const i = ZOOM_STEPS.findIndex((z) => z >= zoom);
              const idx = Math.max(0, (i < 0 ? ZOOM_STEPS.length - 1 : i) - 1);
              changeZoom(ZOOM_STEPS[idx]);
            }}
            disabled={zoom <= 1}
            style={{
              width: 44, height: 44, borderRadius: 22,
              background: "rgba(8,8,7,0.85)",
              color: "#f0ece4",
              border: `1px solid ${GOLD}`,
              fontSize: 22, fontFamily: "Barlow, sans-serif",
              cursor: zoom <= 1 ? "not-allowed" : "pointer",
              opacity: zoom <= 1 ? 0.5 : 1,
              lineHeight: 1,
            }}
          >−</button>
        </div>
      </div>

      {/* Sticky action bar */}
      <div
        style={{
          flexShrink: 0,
          padding: "12px 14px calc(env(safe-area-inset-bottom, 0px) + 12px)",
          background: "rgba(8,8,7,0.96)",
          borderTop: "1px solid rgba(255,255,255,0.06)",
        }}
      >
        <button
          disabled={cardCorners.length < 2 || faceEdges.length < 2}
          onClick={() => onCalculate([cardCorners[0], cardCorners[1]], [faceEdges[0], faceEdges[1]])}
          style={{
            background: cardCorners.length < 2 || faceEdges.length < 2 ? "rgba(202,164,73,0.3)" : GOLD,
            color: BG,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 500,
            fontSize: "0.78rem",
            padding: "16px 24px",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            border: "none",
            cursor: cardCorners.length < 2 || faceEdges.length < 2 ? "not-allowed" : "pointer",
            height: 52,
            width: "100%",
          }}
        >
          {cardCorners.length < 2 || faceEdges.length < 2
            ? (4 - totalPoints === 1 ? tFit(lang, "annotate.calc_pending_one", { n: 4 - totalPoints }) : tFit(lang, "annotate.calc_pending_many", { n: 4 - totalPoints }))
            : tFit(lang, "annotate.calc_ready")}
        </button>
      </div>
    </div>
  );
}

/* ─────────────── Result ─────────────── */

interface ResultStepProps {
  measurements: Measurements;
  recommendation: Recommendation;
  faceShape: FaceShapeResult | null;
  onRetake: () => void;
  lang: Lang;
  quizNote?: { reason: string; warn: boolean } | null;
}

function ResultStep({ measurements, recommendation: baseRecommendation, faceShape, onRetake, lang, quizNote }: ResultStepProps) {
  const { user: authedUser } = useAuth();
  // Depth correction: if the card was held in front of the face (not flush to skin),
  // it appears larger in pixels → face width is underestimated. Assuming a typical
  // capture distance of ~60 cm, a gap g (cm) scales the result by 60 / (60 - g).
  const [cardOffset, setCardOffset] = useState(false);
  const [gapCm, setGapCm] = useState(2);
  const CAPTURE_DIST_CM = 60;
  const correctionFactor = cardOffset
    ? CAPTURE_DIST_CM / Math.max(1, CAPTURE_DIST_CM - gapCm)
    : 1;
  const adjustedFace = Math.round(measurements.faceWidthMm * correctionFactor);
  const adjustedNose = Math.round(measurements.noseWidthMm * correctionFactor);
  const recommendation = cardOffset
    ? getRecommendation(adjustedFace, adjustedNose)
    : baseRecommendation;

  // Confidence rating: combines scanner confidence with depth-correction state.
  const confidenceRating: "high" | "medium" | "low" =
    cardOffset && gapCm >= 2
      ? "low"
      : adjustedFace < 140 || adjustedFace > 170
        ? "medium"
        : measurements.confidence === "high"
          ? "high"
          : "medium";
  const confidenceCopy = {
    high: { label: tFit(lang, "result.conf_high"), color: "hsl(var(--cream))", body: tFit(lang, "result.conf_high_body") },
    medium: { label: tFit(lang, "result.conf_medium"), color: GOLD, body: tFit(lang, "result.conf_medium_body") },
    low: { label: tFit(lang, "result.conf_low"), color: "#c47a4a", body: tFit(lang, "result.conf_low_body") },
  }[confidenceRating];

  // Persist the latest scan so other parts of the app (bespoke configurator,
  // manual fit page) can prefill measurements without re-scanning.
  useEffect(() => {
    saveScanResult({
      faceWidthMm: adjustedFace,
      noseWidthMm: adjustedNose,
      confidence: confidenceRating,
    });
  }, [adjustedFace, adjustedNose, confidenceRating]);


  const handleCta = () => {
    pushEvent("scan_cta_clicked", {
      cta_label: recommendation.primaryCta.toLowerCase().replace(/[^a-z]+/g, "_"),
      recommendation_type: recommendation.type,
      card_offset: cardOffset,
      gap_cm: cardOffset ? gapCm : 0,
      adjusted_face_width_mm: adjustedFace,
    });
  };

  const downloadCard = () => {
    const c = document.createElement("canvas");
    c.width = 800;
    c.height = 500;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = GOLD;
    ctx.font = "300 36px 'Cormorant Garamond', serif";
    ctx.fillText("Woolet AI Fit", 60, 80);
    ctx.fillStyle = "#888";
    ctx.font = "300 14px Barlow, sans-serif";
    ctx.fillText("FACE WIDTH", 60, 160);
    ctx.fillText("NOSE WIDTH", 420, 160);
    ctx.fillStyle = GOLD;
    ctx.font = "300 96px 'Cormorant Garamond', serif";
    ctx.fillText(`${adjustedFace} mm`, 60, 250);
    ctx.fillText(`${adjustedNose} mm`, 420, 250);
    ctx.fillStyle = "#888";
    ctx.font = "300 14px Barlow, sans-serif";
    ctx.fillText(`Confidence: ${measurements.confidence}`, 60, 300);
    ctx.fillText("woolet.co/en/fit", 60, 460);

    const link = document.createElement("a");
    link.download = "woolet-fit.png";
    link.href = c.toDataURL("image/png");
    link.click();
  };

  return (
    <div className="flex flex-col gap-7">
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        {[1, 2, 3, 4].map((n) => (
          <span key={n} style={{ width: 8, height: 8, borderRadius: "50%", background: GOLD, display: "inline-block" }} />
        ))}
        <span style={{ marginLeft: 10, color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.7rem", letterSpacing: "0.18em", textTransform: "uppercase" }}>
          {tFit(lang, "result.step_label")}
        </span>
      </div>

      {/* Headline metric: face width */}
      <div
        style={{
          border: `1px solid ${GOLD}`,
          borderRadius: 10,
          padding: "32px 26px 28px",
          background: "rgba(201,168,76,0.04)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 14,
          textAlign: "center",
        }}
      >
        <div style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.7rem", letterSpacing: "0.22em", textTransform: "uppercase" }}>
          {tFit(lang, "result.head_width")}
        </div>
        <div
          className="scan-result-number font-display"
          style={{ color: GOLD, fontWeight: 300, fontSize: "clamp(3.75rem, 13vw, 6rem)", lineHeight: 1, display: "flex", alignItems: "baseline", gap: 8, justifyContent: "center" }}
        >
          <span>{adjustedFace}</span>
          <span style={{ fontSize: "0.32em", color: MUTED, letterSpacing: "0.05em" }}>mm</span>
        </div>
        {cardOffset && (
          <div style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.72rem", letterSpacing: "0.08em" }}>
            {tFit(lang, "result.raw", { n: measurements.faceWidthMm })}
          </div>
        )}
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 14px",
            borderRadius: 999,
            background: `${confidenceCopy.color}22`,
            border: `1px solid ${confidenceCopy.color}55`,
          }}
        >
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: confidenceCopy.color, display: "inline-block" }} />
          <span style={{ color: confidenceCopy.color, fontFamily: "Barlow, sans-serif", fontSize: "0.72rem", letterSpacing: "0.14em", textTransform: "uppercase", fontWeight: 500 }}>
            ~ {confidenceCopy.label}
          </span>
        </div>
      </div>

      {/* Where you fall — gradient scale */}
      {(() => {
        const SCALE_MIN = 120;
        const SCALE_MAX = 180;
        const clamp = (n: number) => Math.max(SCALE_MIN, Math.min(SCALE_MAX, n));
        const pct = (n: number) => ((clamp(n) - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * 100;
        const userPct = pct(adjustedFace);
        const thresholdPct = pct(155);
        return (
          <div
            style={{
              border: "1px solid hsl(var(--border))",
              borderRadius: 10,
              padding: "22px 22px 26px",
              background: "hsl(var(--card))",
              display: "flex",
              flexDirection: "column",
              gap: 18,
            }}
          >
            <div style={{ color: "hsl(var(--cream))", fontFamily: "Barlow, sans-serif", fontSize: "0.95rem", fontWeight: 500 }}>
              {tFit(lang, "result.where_you_fall")}
            </div>
            <div style={{ position: "relative", height: 10, marginTop: 18 }}>
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: 999,
                  background: "linear-gradient(90deg, #3ec79a 0%, #4aa6d6 45%, #7a6cf0 75%, #2a2638 100%)",
                  opacity: 0.85,
                }}
              />
              {/* Threshold marker at 155mm */}
              <div style={{ position: "absolute", left: `${thresholdPct}%`, top: -10, bottom: -10, width: 2, background: GOLD, transform: "translateX(-1px)" }} />
              <div style={{ position: "absolute", left: `${thresholdPct}%`, top: 14, transform: "translateX(-50%)", color: GOLD, fontFamily: "Barlow, sans-serif", fontSize: "0.7rem", letterSpacing: "0.05em", whiteSpace: "nowrap" }}>
                155 mm
              </div>
              {/* User marker */}
              <div
                style={{
                  position: "absolute",
                  left: `${userPct}%`,
                  top: "50%",
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: "hsl(var(--cream))",
                  border: `2px solid ${GOLD}`,
                  transform: "translate(-50%, -50%)",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.4)",
                }}
              />
              <div
                style={{
                  position: "absolute",
                  left: `${userPct}%`,
                  top: 14,
                  transform: `translateX(${userPct > 85 ? "-100%" : userPct < 15 ? "0%" : "-50%"})`,
                  color: "hsl(var(--cream))",
                  fontFamily: "Barlow, sans-serif",
                  fontSize: "0.78rem",
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                }}
              >
                {adjustedFace} mm
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", marginTop: 18 }}>
              <span>{tFit(lang, "result.narrow")}</span>
              <span>{tFit(lang, "result.wide")}</span>
            </div>
          </div>
        );
      })()}

      {/* Nose width — secondary */}
      <div
        style={{
          border: "1px solid hsl(var(--border))",
          borderRadius: 10,
          padding: "20px 22px",
          background: "hsl(var(--card))",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 16,
        }}
      >
        <div style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.72rem", letterSpacing: "0.18em", textTransform: "uppercase" }}>
          {tFit(lang, "result.nose_width")}
        </div>
        <div className="font-display" style={{ color: GOLD, fontWeight: 300, fontSize: "clamp(1.6rem, 4vw, 2.1rem)", lineHeight: 1 }}>
          {adjustedNose} <span style={{ fontSize: "0.55em", color: MUTED }}>mm</span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <p style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", lineHeight: 1.5, margin: 0 }}>
          {confidenceCopy.body}
        </p>
      </div>

      {/* Card-offset correction */}
      <div style={{ border: "1px solid hsl(var(--border))", borderRadius: 8, padding: "16px 18px", display: "flex", flexDirection: "column", gap: 12 }}>
        <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={cardOffset}
            onChange={(e) => {
              setCardOffset(e.target.checked);
              pushEvent("scan_card_offset_toggled", { enabled: e.target.checked });
            }}
            style={{ marginTop: 3, accentColor: GOLD, width: 16, height: 16 }}
          />
          <span style={{ color: "hsl(var(--cream))", fontFamily: "Barlow, sans-serif", fontSize: "0.85rem", lineHeight: 1.45 }}>
            {tFit(lang, "result.card_offset_label")}
          </span>
        </label>
        {cardOffset && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingLeft: 26 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <span style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.72rem", letterSpacing: "0.12em", textTransform: "uppercase" }}>
                {tFit(lang, "result.approx_gap")}
              </span>
              <span style={{ color: GOLD, fontFamily: "Barlow, sans-serif", fontSize: "0.85rem", fontWeight: 500 }}>
                {gapCm.toFixed(1)} cm
              </span>
            </div>
            <input
              type="range"
              min={0.5}
              max={5}
              step={0.5}
              value={gapCm}
              onChange={(e) => setGapCm(parseFloat(e.target.value))}
              style={{ accentColor: GOLD, width: "100%" }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase" }}>
              <span>{tFit(lang, "result.touching")}</span>
              <span>{tFit(lang, "result.held_out")}</span>
            </div>
            <p style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.74rem", lineHeight: 1.5, margin: "4px 0 0" }}>
              {tFit(lang, "result.correction_note", { pct: Math.round((correctionFactor - 1) * 1000) / 10, raw: measurements.faceWidthMm, adj: adjustedFace })}
            </p>
          </div>
        )}
      </div>


      {adjustedFace < 145 && (
        <div
          role="alert"
          style={{
            border: `1px solid ${GOLD}`,
            background: "rgba(201,168,76,0.10)",
            borderRadius: 8,
            padding: "16px 18px",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div
            style={{
              color: GOLD,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              fontWeight: 500,
            }}
          >
            {tFit(lang, "result.low_title")}
          </div>
          <p style={{ color: "hsl(var(--cream-dim))", fontFamily: "Barlow, sans-serif", fontSize: "0.88rem", lineHeight: 1.55, margin: 0 }}>
            {tFit(lang, "result.low_body", { n: adjustedFace })}
          </p>
          <button
            type="button"
            onClick={() => {
              pushEvent("scan_sanity_check_rescan", { face_width_mm: measurements.faceWidthMm });
              onRetake();
            }}
            style={{
              alignSelf: "flex-start",
              background: GOLD,
              color: BG,
              border: "none",
              borderRadius: 4,
              padding: "10px 18px",
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.78rem",
              letterSpacing: "0.12em",
              textTransform: "uppercase",
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            {tFit(lang, "result.rescan_flat")}
          </button>
        </div>
      )}

      {faceShape && (
        <div
          style={{
            border: `1px solid ${GOLD}`,
            borderRadius: 8,
            padding: "22px 22px",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            background: "rgba(202,164,73,0.06)",
          }}
        >
          <span
            style={{
              alignSelf: "flex-start",
              color: GOLD,
              fontFamily: "Barlow, sans-serif",
              fontWeight: 500,
              fontSize: "0.75rem",
              letterSpacing: "0.22em",
              textTransform: "uppercase",
            }}
          >
            {tFit(lang, "result.face_shape_label")} {faceShape.label}
          </span>
          <h3 className="font-display text-woolet-white" style={{ fontSize: "clamp(1.25rem, 2.2vw, 1.55rem)", fontWeight: 300, lineHeight: 1.25, margin: 0 }}>
            {tFit(lang, "result.face_shape_h_pre")} <em style={{ fontStyle: "italic", color: GOLD }}>{faceShape.modelName}</em>
          </h3>
          <p className="text-cream-dim" style={{ fontSize: "0.92rem", fontWeight: 300, lineHeight: 1.55, margin: 0 }}>
            {faceShape.reason}
          </p>
          {adjustedFace >= 160 && (
            <p style={{ color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", lineHeight: 1.5, margin: 0 }}>
              {tFit(lang, "result.face_shape_extra", { n: adjustedFace })}
            </p>
          )}
          <Link
            to={faceShape.modelHref}
            style={{
              alignSelf: "flex-start",
              marginTop: 4,
              background: GOLD,
              color: BG,
              fontFamily: "Barlow, sans-serif",
              fontWeight: 500,
              fontSize: "0.7rem",
              padding: "12px 22px",
              letterSpacing: "0.2em",
              textTransform: "uppercase",
              textDecoration: "none",
            }}
          >
            {tFit(lang, "result.see_woolet", { model: faceShape.recommendedModel })}
          </Link>
        </div>
      )}



      {/* Recommended frame width — the headline takeaway for shoppers */}
      <div
        style={{
          borderRadius: 10,
          border: `1.5px solid ${GOLD}`,
          background: "linear-gradient(180deg, rgba(202,164,73,0.14), rgba(202,164,73,0.04))",
          padding: "20px 22px",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <span
          style={{
            color: GOLD,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 600,
            fontSize: "0.75rem",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
          }}
        >
          {tFit(lang, "result.frame_reco_label")}
        </span>
        <div
          className="font-display text-woolet-white"
          style={{ fontSize: "clamp(1.8rem, 4vw, 2.4rem)", fontWeight: 300, lineHeight: 1.05 }}
        >
          {adjustedFace}<span style={{ color: GOLD }}>{lang === "de" ? "-" : "–"}</span>{adjustedFace + 6}<span style={{ color: "rgba(240,236,228,0.6)", fontSize: "0.6em", marginLeft: 6 }}>mm</span>
        </div>
        <p
          className="text-cream-dim"
          style={{ fontSize: "0.9rem", fontWeight: 300, lineHeight: 1.55, margin: 0 }}
        >
          {tFit(lang, "result.frame_reco_body", { min: adjustedFace, max: adjustedFace + 6 })}
        </p>
      </div>

      <div
        style={{
          border: `1px solid ${recommendation.badgeColor}`,
          borderRadius: 8,
          padding: "24px 22px",
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        <span
          style={{
            alignSelf: "flex-start",
            background: recommendation.badgeColor,
            color: BG,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 500,
            fontSize: "0.75rem",
            padding: "5px 10px",
            letterSpacing: "0.18em",
            textTransform: "uppercase",
          }}
        >
          {renderWordmarkBadge(recommendation.badgeLabel)}
        </span>
        <h3 className="font-display text-woolet-white" style={{ fontSize: "clamp(1.4rem, 2.6vw, 1.8rem)", fontWeight: 300, lineHeight: 1.2 }}>
          {recommendation.title}
        </h3>
        <p className="text-cream-dim" style={{ fontSize: "0.95rem", fontWeight: 300, lineHeight: 1.6 }}>
          {recommendation.body}
        </p>
      </div>

      {quizNote && (
        <div
          role="note"
          style={{
            border: `1px solid ${quizNote.warn ? "rgba(232,93,93,0.45)" : "rgba(202,164,73,0.45)"}`,
            background: quizNote.warn ? "rgba(232,93,93,0.06)" : "rgba(202,164,73,0.06)",
            padding: "12px 14px",
            borderRadius: 6,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <span
            style={{
              color: quizNote.warn ? "#e85d5d" : GOLD,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.75rem",
              letterSpacing: "0.22em",
              textTransform: "uppercase",
              fontWeight: 500,
            }}
          >
            {quizNote.warn ? "Scan and quiz disagree" : "Combined with your quiz answers"}
          </span>
          <span
            style={{
              color: "rgba(240,236,228,0.88)",
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.85rem",
              lineHeight: 1.5,
              fontWeight: 300,
            }}
          >
            {quizNote.reason}
          </span>
        </div>
      )}

      <div className="scan-cta-primary flex flex-col gap-2">
        {lang === "de" ? (
          adjustedFace >= 155 && adjustedFace <= 161 ? (
            <>
              <p className="font-display text-xl text-woolet-white">Passt: Woolet 007 oder 009 mit 158 mm</p>
              <DeReservationCta source="fit_result" />
              <Link to="/de/kollektion" className="text-center font-body text-sm text-primary underline underline-offset-4">Kollektion ansehen</Link>
            </>
          ) : (
            <>
              <p className="font-display text-xl text-woolet-white">Für dich: Maßanfertigung von 145 bis 160 mm</p>
              <Link to="/de/bespoke" className="flex h-12 items-center justify-center bg-primary px-7 font-body text-xs font-semibold uppercase tracking-[0.2em] text-background no-underline">Maßanfertigung ansehen</Link>
            </>
          )
        ) : <><Link
          to={localePath(lang, "/products/009")}
          onClick={handleCta}
          style={{
            background: GOLD,
            color: BG,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 500,
            fontSize: "0.72rem",
            padding: "16px 28px",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            textDecoration: "none",
            textAlign: "center",
            height: 48,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {authedUser ? tFit(lang, "result.cta_account") : tFit(lang, "result.cta_prefill")}
        </Link>
        <Link
          to={localePath(lang, "/products/009")}
          onClick={handleCta}
          style={{
            background: "transparent",
            border: "1px solid hsl(var(--border))",
            color: "hsl(var(--cream-dim))",
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.72rem",
            padding: "12px 0",
            letterSpacing: "0.18em",
            textTransform: "uppercase",
            textDecoration: "none",
            textAlign: "center",
          }}
        >
          {recommendation.primaryCta}
        </Link></>}

        <button
          onClick={downloadCard}
          style={{ background: "transparent", border: "none", color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", padding: "8px 0", cursor: "pointer", textDecoration: "underline" }}
        >
          {tFit(lang, "result.save")}
        </button>
        <button
          onClick={onRetake}
          style={{ background: "transparent", border: "none", color: MUTED, fontFamily: "Barlow, sans-serif", fontSize: "0.78rem", padding: "4px 0", cursor: "pointer", textDecoration: "underline" }}
        >
          {tFit(lang, "result.rescan")}
        </button>
      </div>
    </div>
  );
}

/* ─────────────── Email gate (mobile) ─────────────── */

function EmailGateStep({
  faceWidthMm,
  noseWidthMm,
  confidence,
  recommendation,
  device,
  lang,
  onSubmitted,
}: {
  faceWidthMm: number;
  noseWidthMm: number;
  confidence?: string | null;
  recommendation: Recommendation;
  device: "mobile" | "desktop";
  lang: Lang;
  onSubmitted: (email: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [agree, setAgree] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLSpanElement | null>(null);
  // Exactly one Meta Lead per email submission (double submit / re-render safe).
  const leadFiredRef = useRef(false);

  // Mobile keyboards frequently push the error off-screen — pull it back.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [error]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = z.string().trim().toLowerCase().email("Enter a valid email address").max(255).safeParse(email);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? tFit(lang, "email.err_invalid"));
      pushEvent("scan_email_failed", { device });
      clarityEvent("scan_email_failed");
      return;
    }
    if (!agree) {
      setError(tFit(lang, "email.err_accept"));
      pushEvent("scan_email_failed", { device });
      clarityEvent("scan_email_failed");
      return;
    }
    setSubmitting(true);
    try {
      // Persist the scan to scan_sessions with the captured email so it can be
      // linked to the user's account on sign-in (via link_user_data_by_email).
      supabase.functions
        .invoke("scan-session-create", {
          body: {
            email: parsed.data,
            status: "completed",
            face_width_mm: faceWidthMm,
            nose_width_mm: noseWidthMm,
            recommendation_type: recommendation.type,
            confidence: confidence ?? null,
            user_agent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 255) : null,
          },
        })
        .then(({ error: insErr }) => {
          if (insErr) console.warn("[scan email gate] scan_sessions insert failed", insErr);
        });

      // Meta Lead attribution: same pattern as WaitlistForm — one event_id
      // shared by the browser push (below) and the server-side CAPI Lead that
      // mailerlite-subscribe sends.
      const leadAttribution = buildLeadAttribution();

      // Fire-and-forget — a slow MailerLite response must never hold the
      // button in the submitting state; its failure is non-blocking anyway.
      supabase.functions
        .invoke("mailerlite-subscribe", {
          body: {
            ...getAttribution(),
            email: parsed.data,
            face_width: String(Math.round(faceWidthMm)),
            source: "scan",
            device,
            ...leadAttribution,
          },
        })
        .then(({ data: mlData, error: mlErr }) => {
          if (mlErr) {
            console.warn("[scan email gate] mailerlite failed", mlErr);
            return;
          }
          // Browser Meta Lead (GTM pixel bridge) - deduped with the server Lead
          // via meta_event_id; only for a new subscriber, once per submission.
          if (mlData?.is_new === false || leadFiredRef.current || typeof window === "undefined") return;
          leadFiredRef.current = true;
          window.dataLayer = window.dataLayer || [];
          window.dataLayer.push({
            event: "meta_lead",
            meta_event_name: "Lead",
            event_id: leadAttribution.meta_event_id,
            content_name: "Fit scan email",
            content_category: "fit_scan",
          });
        });

      // Fire-and-forget: send measurements + fit recommendation by email via a
      // whitelisted server-side proxy. send-transactional-email itself is
      // service-role gated so callers can only send this specific template.
      const variant: "007" | "009" = recommendation.primaryHref?.includes("009") ? "009" : "007";
      const scanNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      supabase.functions
        .invoke("fit-scan-email-notify", {
          body: {
            email: parsed.data,
            faceWidthMm: Math.round(faceWidthMm),
            noseWidthMm: Math.round(noseWidthMm),
            variant,
            lang,
            scanNonce,
          },
        })
        .then(({ error: emailErr }) => {
          if (emailErr) console.warn("[scan email gate] fit-scan-email-notify failed", emailErr);
        });

      pushEvent("fit_email_captured", { device, face_width: Math.round(faceWidthMm) });
      // Mirror for GA4/dataLayer reconciliation (fit_email_captured stays as-is
      // — it may be wired to Google Ads conversions in the GTM container).
      pushEvent("scan_email_submitted", { device, face_width: Math.round(faceWidthMm) });
      // CLARITY EVENT: scan_email_submitted — fired after successful submit.
      clarityEvent("scan_email_submitted");
      onSubmitted(parsed.data);
    } catch (err) {
      console.error("[scan email gate] submit failed", err);
      pushEvent("scan_email_failed", { device });
      clarityEvent("scan_email_failed");
      toast.error(tFit(lang, "email.toast_save_failed"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        background: "rgba(8,8,7,0.97)",
        border: `1px solid ${GOLD}`,
        borderRadius: 8,
        padding: "28px 24px",
        boxShadow: "0 30px 60px rgba(0,0,0,0.7)",
      }}
      className="flex flex-col gap-5"
    >
      <div className="woolet-eyebrow">
        <div className="woolet-eyebrow-line" />
        <span className="woolet-eyebrow-text">{tFit(lang, "email.eyebrow")}</span>
      </div>
      <h2
        className="font-display text-woolet-white"
        style={{ fontSize: "clamp(1.5rem, 4vw, 2rem)", fontWeight: 300, lineHeight: 1.1, margin: 0 }}
      >
        {tFit(lang, "email.h2_pre")} <em className="italic" style={{ color: GOLD }}>{tFit(lang, "email.h2_em")}</em>
      </h2>
      <p className="text-cream-dim" style={{ fontSize: "0.95rem", fontWeight: 300, lineHeight: 1.5, margin: 0 }}>
        {tFit(lang, "email.desc")}
      </p>

      <form onSubmit={handleSubmit} className="flex flex-col gap-3" noValidate>
        <label
          htmlFor="scan-result-email"
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: "hidden",
            clip: "rect(0,0,0,0)",
            whiteSpace: "nowrap",
            border: 0,
          }}
        >
          {tFit(lang, "email.aria_label")}
        </label>
        <input
          id="scan-result-email"
          type="email"
          inputMode="email"
          autoComplete="email"
          aria-label={tFit(lang, "email.aria_label")}
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={tFit(lang, "email.placeholder")}
          style={{
            background: "rgba(255,255,255,0.05)",
            border: "1px solid rgba(255,255,255,0.18)",
            color: "white",
            padding: "14px 16px",
            fontFamily: "Barlow, sans-serif",
            fontSize: "1rem",
            borderRadius: 4,
          }}
        />

        <label
          htmlFor="scan-result-agree"
          style={{
            display: "flex",
            gap: 10,
            alignItems: "center",
            color: MUTED,
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.78rem",
            lineHeight: 1.5,
            cursor: "pointer",
            margin: "4px 0 0",
            minHeight: 44,
            padding: "6px 0",
          }}
        >
          <input
            id="scan-result-agree"
            type="checkbox"
            checked={agree}
            onChange={(e) => setAgree(e.target.checked)}
            style={{
              accentColor: GOLD,
              width: 20,
              height: 20,
              flexShrink: 0,
            }}
          />
          <span>
            {tFit(lang, "email.agree")}
          </span>
        </label>

        {error && (
          <span
            ref={errorRef}
            role="alert"
            aria-live="assertive"
            style={{ color: "#C13A2E", fontFamily: "Barlow, sans-serif", fontSize: "0.85rem" }}
          >
            {error}
          </span>
        )}
        <button
          type="submit"
          disabled={submitting}
          aria-busy={submitting || undefined}
          style={{
            marginTop: 4,
            background: submitting || !agree ? "rgba(202,164,73,0.4)" : GOLD,
            color: BG,
            fontFamily: "Barlow, sans-serif",
            fontWeight: 500,
            fontSize: "0.78rem",
            padding: "18px 28px",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            border: "none",
            cursor: submitting ? "wait" : "pointer",
            height: 52,
          }}
        >
          {submitting ? tFit(lang, "email.submitting") : tFit(lang, "email.submit")}
        </button>
        {!agree && (
          <p
            style={{
              color: MUTED,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.75rem",
              margin: "2px 0 0",
              textAlign: "center",
            }}
          >
            {tFit(lang, "email.agree_hint")}
          </p>
        )}
        <p
          style={{
            color: MUTED,
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.72rem",
            margin: "2px 0 0",
            textAlign: "center",
          }}
        >
          {tFit(lang, "email.footer")}
        </p>
      </form>
    </div>
  );
}

/* ─────────────── Thank you (after email captured) ─────────────── */

function ResultSentStep({
  email,
  lang,
  faceWidthMm,
  noseWidthMm,
  pdMm,
  recommendation,
}: {
  email: string;
  lang: Lang;
  faceWidthMm: number;
  noseWidthMm: number;
  pdMm?: number;
  recommendation: Recommendation;
}) {
  const primaryHref = recommendation.primaryHref?.startsWith("/")
    ? recommendation.primaryHref
    : localePath(lang, "/products/007");
  return (
    <div className="flex flex-col gap-6" style={{ paddingTop: "1rem" }}>
      <div className="woolet-eyebrow">
        <div className="woolet-eyebrow-line" />
        <span className="woolet-eyebrow-text">{tFit(lang, "sent.eyebrow")}</span>
      </div>
      <h1
        className="font-display text-woolet-white"
        style={{ fontSize: "clamp(1.75rem, 4.5vw, 2.5rem)", fontWeight: 300, lineHeight: 1.05, margin: 0 }}
      >
        {tFit(lang, "sent.h1_pre")} <em className="italic" style={{ color: GOLD }}>{Math.round(faceWidthMm)} mm</em> {tFit(lang, "sent.h1_post")}
      </h1>

      <div
        style={{
          background: "rgba(202,164,73,0.06)",
          border: `1px solid ${GOLD}`,
          borderRadius: 6,
          padding: "20px 22px",
          display: "grid",
          gridTemplateColumns: pdMm ? "1fr 1fr 1fr" : "1fr 1fr",
          gap: 16,
        }}
      >
        <div>
          <div
            style={{
              color: "white",
              fontFamily: "Cormorant Garamond, serif",
              fontSize: "2rem",
              fontWeight: 400,
              lineHeight: 1,
            }}
          >
            {Math.round(faceWidthMm)} <span style={{ fontSize: "0.85rem", color: MUTED }}>mm</span>
          </div>
          <div
            style={{
              color: MUTED,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              marginTop: 6,
            }}
          >
            {tFit(lang, "sent.face_width")}
          </div>
        </div>
        <div>
          <div
            style={{
              color: "white",
              fontFamily: "Cormorant Garamond, serif",
              fontSize: "2rem",
              fontWeight: 400,
              lineHeight: 1,
            }}
          >
            {Math.round(noseWidthMm)} <span style={{ fontSize: "0.85rem", color: MUTED }}>mm</span>
          </div>
          <div
            style={{
              color: MUTED,
              fontFamily: "Barlow, sans-serif",
              fontSize: "0.72rem",
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              marginTop: 6,
            }}
          >
            {tFit(lang, "sent.bridge_width")}
          </div>
        </div>
        {pdMm ? (
          <div>
            <div
              style={{
                color: "white",
                fontFamily: "Cormorant Garamond, serif",
                fontSize: "2rem",
                fontWeight: 400,
                lineHeight: 1,
              }}
            >
              {Math.round(pdMm)} <span style={{ fontSize: "0.85rem", color: MUTED }}>mm</span>
            </div>
            <div
              style={{
                color: MUTED,
                fontFamily: "Barlow, sans-serif",
                fontSize: "0.72rem",
                letterSpacing: "0.14em",
                textTransform: "uppercase",
                marginTop: 6,
              }}
              title="Pupillary distance — useful when ordering prescription lenses."
            >
              PD
            </div>
          </div>
        ) : null}
      </div>

      <div>
        <div
          style={{
            color: GOLD,
            fontFamily: "Barlow, sans-serif",
            fontSize: "0.7rem",
            letterSpacing: "0.22em",
            textTransform: "uppercase",
            marginBottom: 6,
          }}
        >
          {renderWordmarkBadge(recommendation.badgeLabel)}
        </div>
        <div
          className="font-display text-woolet-white"
          style={{ fontSize: "1.4rem", fontWeight: 300, lineHeight: 1.2 }}
        >
          {recommendation.title}
        </div>
        {recommendation.body && (
          <p
            className="text-cream-dim"
            style={{
              fontSize: "0.95rem",
              fontWeight: 300,
              lineHeight: 1.55,
              margin: "8px 0 0",
            }}
          >
            {recommendation.body}
          </p>
        )}
      </div>

      <p
        className="text-cream-dim"
        style={{ fontSize: "0.85rem", fontWeight: 300, lineHeight: 1.55, margin: 0 }}
      >
        {tFit(lang, "sent.copy_sent", { email })}
      </p>

      {lang === "de" ? (
        faceWidthMm >= 155 && faceWidthMm <= 161 ? (
          <div className="flex flex-col gap-3">
            <p className="font-display text-xl text-woolet-white">Passt: Woolet 007 oder 009 mit 158 mm</p>
            <DeReservationCta source="fit_result" />
            <Link to="/de/kollektion" className="text-center font-body text-sm text-primary underline underline-offset-4">Kollektion ansehen</Link>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="font-display text-xl text-woolet-white">Für dich: Maßanfertigung von 145 bis 160 mm</p>
            <Link to="/de/bespoke" className="flex h-12 items-center justify-center bg-primary px-7 font-body text-xs font-semibold uppercase tracking-[0.2em] text-background no-underline">Maßanfertigung ansehen</Link>
          </div>
        )
      ) : <Link
        to={primaryHref}
        style={{
          display: "inline-block",
          textAlign: "center",
          background: GOLD,
          color: BG,
          fontFamily: "Barlow, sans-serif",
          fontWeight: 500,
          fontSize: "0.78rem",
          padding: "18px 28px",
          letterSpacing: "0.22em",
          textTransform: "uppercase",
          textDecoration: "none",
          borderRadius: 4,
        }}
      >
        {tFit(lang, "sent.see_frame")}
      </Link>}
    </div>
  );
}

/* ─────────────── FitLens result → email capture ─────────────── */

/**
 * Offers to email the FitLens measurements to the visitor. The send itself goes
 * through the whitelisted `fit-scan-email-notify` proxy so only this one
 * template can ever be sent, and the address is also pushed to the list with
 * inline consent (no separate checkbox — the copy states it).
 */
function FitLensEmailCapture({
  lang,
  measurements,
  device,
}: {
  lang: Lang;
  measurements: FitLensMeasurements;
  device: "mobile" | "desktop";
}) {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const inputId = `fitlens-email-${lang}`;
  // Exactly one Meta Lead per email submission (double submit / re-render safe).
  const leadFiredRef = useRef(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (status === "sending") return;
    const parsed = z.string().trim().toLowerCase().email().max(255).safeParse(email);
    if (!parsed.success) {
      toast.error(tFit(lang, "email.err_invalid"));
      return;
    }
    setStatus("sending");
    const value = parsed.data;
    try {
      const { error } = await supabase.functions.invoke("fit-scan-email-notify", {
        body: {
          email: value,
          lang,
          faceWidthMm: measurements.faceWidth != null ? Math.round(measurements.faceWidth) : undefined,
          noseWidthMm: measurements.bridge != null ? Math.round(measurements.bridge) : undefined,
          pdMm: measurements.pd != null ? Math.round(measurements.pd) : undefined,
          templeToTempleMm:
            measurements.templeToTemple != null ? Math.round(measurements.templeToTemple) : undefined,
          templeLengthMm:
            measurements.templeLength != null ? Math.round(measurements.templeLength) : undefined,
        },
      });
      if (error) throw error;

      // Meta Lead attribution: same pattern as WaitlistForm — one event_id
      // shared by the browser push (below) and the server-side CAPI Lead that
      // mailerlite-subscribe sends.
      const leadAttribution = buildLeadAttribution();

      supabase.functions
        .invoke("mailerlite-subscribe", {
          body: {
            ...getAttribution(),
            email: value,
            face_width:
              measurements.faceWidth != null ? String(Math.round(measurements.faceWidth)) : undefined,
            source: "fitlens",
            device,
            ...leadAttribution,
          },
        })
        .then(({ data: mlData, error: mlErr }) => {
          if (mlErr) {
            console.warn("[fitlens email] mailerlite failed", mlErr);
            return;
          }
          // Browser Meta Lead (GTM pixel bridge) - deduped with the server Lead
          // via meta_event_id; only for a new subscriber, once per submission.
          if (mlData?.is_new === false || leadFiredRef.current || typeof window === "undefined") return;
          leadFiredRef.current = true;
          window.dataLayer = window.dataLayer || [];
          window.dataLayer.push({
            event: "meta_lead",
            meta_event_name: "Lead",
            event_id: leadAttribution.meta_event_id,
            content_name: "FitLens email",
            content_category: "fitlens",
          });
        });

      setStatus("sent");
      pushEvent("fit_fitlens_email_captured", { device });
      // Mirror for GA4/dataLayer reconciliation; original event stays unchanged.
      pushEvent("scan_email_submitted", { device });
      clarityEvent("scan_email_submitted");
      toast.success(tFit(lang, "email.toast_sent"));
    } catch (err) {
      console.error("[fitlens email] send failed", err);
      setStatus("idle");
      pushEvent("scan_email_failed", { device });
      clarityEvent("scan_email_failed");
      toast.error(tFit(lang, "email.toast_save_failed"));
    }
  };

  if (status === "sent") {
    return (
      <p className="mb-4 text-[14px]" style={{ color: "#EFE9DF", opacity: 0.85 }}>
        {tFit(lang, "fitlens.email_sent")}
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="mb-5">
      <label
        htmlFor={inputId}
        className="mb-2 block text-[13px]"
        style={{ color: "#EFE9DF", opacity: 0.85 }}
      >
        {tFit(lang, "fitlens.email_prompt")}
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id={inputId}
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@email.com"
          className="min-h-[48px] flex-1 rounded-sm border bg-transparent px-4 text-[15px]"
          style={{ borderColor: "rgba(239,233,223,0.28)", color: "#EFE9DF" }}
        />
        <button
          type="submit"
          disabled={status === "sending"}
          className="min-h-[48px] rounded-sm px-5 text-[12px] uppercase tracking-[0.2em] disabled:opacity-60"
          style={{ background: GOLD, color: "#0B0A09", fontFamily: "Barlow, sans-serif" }}
        >
          {status === "sending" ? tFit(lang, "fitlens.email_sending") : tFit(lang, "fitlens.email_cta")}
        </button>
      </div>
      <p className="mt-2 text-[12px]" style={{ color: "#EFE9DF", opacity: 0.55 }}>
        {tFit(lang, "fitlens.email_consent")}
      </p>
    </form>
  );
}

/* ─────────────── Page shell ─────────────── */


export default function FitScan() {
  const { lang: paramLang } = useParams<{ lang: string }>();
  const lang: Lang = paramLang && isValidLang(paramLang) ? paramLang : "en";
  const navigate = useNavigate();
  const isMobile = useIsMobile(typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false);
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  // `sid` = new "lead already captured on the other device" flag (random UUID).
  // `s`   = legacy supabase scan-session id (kept for back-compat).
  const sidParam = searchParams.get("sid");
  // Phone side of the desktop QR handoff.
  const qrArrivalFiredRef = useRef(false);
  useEffect(() => {
    if (qrArrivalFiredRef.current || searchParams.get("utm_source") !== "desktop_qr") return;
    qrArrivalFiredRef.current = true;
    clarityEvent("fit_qr_arrival");
    pushGtmEvent("fit_qr_arrival", { page: window.location.pathname });
  }, [searchParams]);
  const sessionId = searchParams.get("s");
  const sessionToken = searchParams.get("t");
  // If the visitor arrived via the desktop→QR handoff OR is already logged in,
  // skip the email gate — we already have a verified address for them.
  const emailAlreadyCaptured = !!sidParam || !!sessionId || !!user;

  // `bsp` + `t` arrive with the scan link we email after the interview is
  // booked. The pair is checked server-side; the case number alone never
  // reveals a name.
  const bspParam = searchParams.get("bsp");
  const [caseContext, setCaseContext] = useState<BespokeScanContext | null>(() => readScanContext());
  useEffect(() => {
    if (!bspParam || !sessionToken) return;
    let cancelled = false;
    supabase.functions
      .invoke("bespoke-scan-context", { body: { caseNo: bspParam, token: sessionToken } })
      .then(({ data, error }) => {
        if (cancelled || error || data?.status !== "ready") return;
        const ctx: BespokeScanContext = {
          caseNo: data.caseNo,
          firstName: data.firstName ?? null,
          stage: data.stage ?? null,
          verified: true,
        };
        setCaseContext(ctx);
        writeScanContext(ctx);
      });
    return () => {
      cancelled = true;
    };
  }, [bspParam, sessionToken]);

  const [step, setStep] = useState<Step>("welcome");
  const [frame, setFrame] = useState<CapturedFrame | null>(null);
  const [measurements, setMeasurements] = useState<Measurements | null>(null);
  const [recommendation, setRecommendation] = useState<Recommendation | null>(null);
  const [faceShape, setFaceShape] = useState<FaceShapeResult | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  // Validated measurements handed over by the external FitLens widget.
  const [fitLensMeasurements, setFitLensMeasurements] = useState<FitLensMeasurements | null>(null);
  // When the current FitLens run was opened — used to discard replayed results.
  const fitLensOpenedAtRef = useRef<number | null>(null);
  const fitLensResultDedupeRef = useRef(createFitLensResultDedupe());
  const [errorKind, setErrorKind] = useState<"recoverable" | "unsupported" | null>(null);
  const [cameraErrorType, setCameraErrorType] = useState<CameraErrorType | null>(null);
  const [supported, setSupported] = useState<boolean>(true);
  const [secureCtx, setSecureCtx] = useState<boolean>(true);
  const [retryCount, setRetryCount] = useState(0);
  const [autoFallback, setAutoFallback] = useState<"no_edge" | "validation" | null>(null);
  const [prefillPoints, setPrefillPoints] = useState<{ card: [Point, Point]; face: [Point, Point] } | null>(null);
  const [quizReconcileNote, setQuizReconcileNote] = useState<{ reason: string; warn: boolean } | null>(null);
  const [emailCaptured, setEmailCaptured] = useState<boolean>(emailAlreadyCaptured);
  const [capturedEmail, setCapturedEmail] = useState<string>(user?.email ?? "");
  // Bridge-fit quiz: rendered inside the "analyzing" step so the user answers
  // during the ~12s Gemini roundtrip. Answers feed getRecommendation() to
  // route between 007 / 009 / bespoke.
  const [bridgeAnswers, setBridgeAnswers] = useState<BridgeQuizAnswers>(EMPTY_BRIDGE_ANSWERS);
  const [bridgeQuizDone, setBridgeQuizDone] = useState(false);
  const bridgeAnswersRef = useRef<BridgeQuizAnswers>(EMPTY_BRIDGE_ANSWERS);
  const bridgeQuizDoneRef = useRef(false);
  useEffect(() => { bridgeAnswersRef.current = bridgeAnswers; }, [bridgeAnswers]);
  useEffect(() => { bridgeQuizDoneRef.current = bridgeQuizDone; }, [bridgeQuizDone]);
  // Holds a completed scan payload until the user finishes/skips the quiz.
  const pendingResultRef = useRef<null | { measurements: Measurements; frame: CapturedFrame }>(null);
  const [analyzingReady, setAnalyzingReady] = useState(false);

  // Visitors can run FitLens on this device (webcam or phone camera) or hand
  // off to a phone via the QR code shown on desktop.


  useEffect(() => {
    if (typeof window === "undefined") return;
    const isSecure = window.isSecureContext || window.location.hostname === "localhost";
    const hasGetUserMedia = !!navigator.mediaDevices?.getUserMedia;
    const webgl = hasWebGL();
    setSecureCtx(isSecure);
    // CPU fallback exists, so WebGL is not strictly required — but we still need camera + secure context.
    setSupported(isSecure && hasGetUserMedia);
    if (!webgl) {
      // We'll still try (CPU delegate). Surface as info, not blocker.
      console.info("[scan] WebGL unavailable — will try CPU inference");
    }
  }, []);

  // CLARITY EVENT: scan_mobile_opened — fired once when /fit loads on a phone
  // OR with a ?sid= param (the QR handoff target). Guarded by a ref so it
  // doesn't re-fire on re-renders.
  const mobileOpenedFiredRef = useRef(false);
  useEffect(() => {
    if (mobileOpenedFiredRef.current) return;
    if (isMobile || !!sidParam) {
      mobileOpenedFiredRef.current = true;
      clarityEvent("scan_mobile_opened");
    }
  }, [isMobile, sidParam]);

  // Handoff: when the phone opens a scan via QR (s=sessionId), mark it connected
  // so the originating desktop sees the "Phone connected" status immediately.
  useEffect(() => {
    if (!sessionId || !sessionToken) return;
    supabase.functions
      .invoke("scan-session-update", {
        body: { id: sessionId, token: sessionToken, status: "connected" },
      })
      .then(({ error }) => {
        if (error) console.warn("[scan] connect status update failed", error);
      });
  }, [sessionId, sessionToken]);

  // FitLens hand-over: the embed dispatches a bubbling `fitlens:result` event
  // with the measurement payload. We validate it against our own ranges, mirror
  // it into the bespoke config (localStorage) and — when this page was opened
  // through the desktop→phone QR handoff — push it to the scan session so the
  // configurator's poller autofills on the other device.
  useEffect(() => {
    const onResult = (event: Event) => {
      const detail = (event as CustomEvent).detail;

      // The embed and our message bridge can both dispatch the same result —
      // process each scan once (measurementId, or measurements+timestamp).
      if (fitLensResultDedupeRef.current.isDuplicate(detail)) return;

      // Guard against the embed replaying a cached result from a previous run:
      // anything stamped before the current scan was opened is stale.
      const openedAt = fitLensOpenedAtRef.current;
      const stamp = readResultTimestamp(detail);
      if (openedAt && stamp && stamp < openedAt - 5000) {
        console.warn("[fitlens] ignored stale result", { stamp, openedAt });
        return;
      }

      const parsed = parseFitLensEvent(detail);
      const mapped = parsed.measurements;
      const keys = Object.keys(mapped);
      if (keys.length === 0) {
        console.warn("[fitlens] result had no usable measurements", detail);
        pushEvent("fit_fitlens_result", { usable: 0 });
        return;
      }

      // Always replace — never merge with the previous run, otherwise fields the
      // new scan did not return would keep showing older millimetres.
      const stored = applyFitLensToBespokeConfig(mapped);
      setFitLensMeasurements(mapped);
      pushEvent("fit_fitlens_result", { usable: keys.length, fields: keys.join(","), stored: stored ? 1 : 0 });

      // A signed token is verified server-side; without one the numbers are
      // recorded as reported-by-the-widget. Never blocks the UI.
      void recordFitLensEvent(parsed, sessionId ?? null).then(({ source }) =>
        pushEvent("fit_fitlens_verified", { source }),
      );


      if (sessionId && sessionToken) {
        supabase.functions
          .invoke("scan-session-update", {
            body: {
              id: sessionId,
              token: sessionToken,
              status: "completed",
              face_width_mm: mapped.faceWidth != null ? Math.round(mapped.faceWidth) : undefined,
              nose_width_mm: mapped.bridge != null ? Math.round(mapped.bridge) : undefined,
            },
          })
          .then(({ error }) => {
            if (error) console.warn("[fitlens] scan session sync failed", error);
          });
      }
    };

    document.addEventListener("fitlens:result", onResult as EventListener);
    return () => document.removeEventListener("fitlens:result", onResult as EventListener);
  }, [sessionId, sessionToken]);



  const goWelcome = () => {
    setFrame(null);
    setMeasurements(null);
    setRecommendation(null);
    setFaceShape(null);
    setErrorMsg("");
    setErrorKind(null);
    setBridgeAnswers(EMPTY_BRIDGE_ANSWERS);
    setBridgeQuizDone(false);
    setAnalyzingReady(false);
    pendingResultRef.current = null;
    setStep("welcome");
  };

  const startScan = () => {
    pushEvent("scan_started");
    clarityEvent("scan_started");
    setErrorMsg("");
    setErrorKind(null);
    setCameraErrorType(null);
    setStep("camera");
  };

  const retryScan = () => {
    resetLandmarkers();
    setRetryCount((n) => n + 1);
    startScan();
  };

  const runCalculate = (
    f: CapturedFrame,
    c1: Point,
    c2: Point,
    f1?: Point,
    f2?: Point,
  ): boolean => {
    try {
      const mRaw = calculateMeasurements(f.landmarks, f.width, c1, c2, f1, f2);

      // Reconcile against quiz prior (if user took /fit/quick earlier).
      const prior = loadQuizPrior();
      const rec = reconcileScan({
        scanFaceMm: mRaw.faceWidthMm,
        scanNoseMm: mRaw.noseWidthMm,
        scanConfidence: mRaw.confidence,
        prior,
      });
      const m: Measurements = {
        ...mRaw,
        faceWidthMm: rec.faceWidthMm,
        noseWidthMm: rec.noseWidthMm,
      };
      setQuizReconcileNote(rec.reason ? { reason: rec.reason, warn: rec.warn } : null);

      const r = getRecommendation(m.faceWidthMm, m.noseWidthMm, bridgeAnswersRef.current);
      const shape = detectFaceShape(f.landmarks, f.width, f.height);
      setMeasurements(m);
      setRecommendation(r);
      setFaceShape(shape);
      pushEvent("scan_completed", {
        face_width_mm: m.faceWidthMm,
        nose_width_mm: m.noseWidthMm,
        recommendation_type: r.type,
        confidence: m.confidence,
        auto_corners: !f1 && !f2,
        has_session: !!sessionId,
        quiz_prior_used: !!prior,
        quiz_adjusted: rec.adjusted,
        quiz_delta_mm: rec.deltaMm,
        scan_raw_face_mm: mRaw.faceWidthMm,
      });
      // GA4 key event (one per session across scan methods).
      trackFitScanComplete({ method: "camera_native", faceWidthMm: m.faceWidthMm });
      // CLARITY EVENT: scan_completed + tag session with the measured width bucket.
      clarityEvent("scan_completed");
      claritySet("scan_result", String(m.faceWidthMm));
      // If this scan was opened via QR handoff, sync the result so the
      // originating desktop session can render it in real time.
      if (sessionId && sessionToken) {
        supabase.functions
          .invoke("scan-session-update", {
            body: {
              id: sessionId,
              token: sessionToken,
              status: "completed",
              face_width_mm: m.faceWidthMm,
              nose_width_mm: m.noseWidthMm,
              recommendation_type: r.type,
              confidence: m.confidence,
              user_agent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 255) : null,
            },
          })
          .then(({ error: updErr }) => {
            if (updErr) console.warn("[scan] session sync failed", updErr);
          });
      } else if (user?.email) {
        // Logged-in user without an existing session row: persist the scan
        // directly to their account so it shows up in /account immediately.
        supabase
          .from("scan_sessions")
          .insert({
            email: user.email,
            user_id: user.id,
            status: "completed",
            face_width_mm: m.faceWidthMm,
            nose_width_mm: m.noseWidthMm,
            recommendation_type: r.type,
            confidence: m.confidence,
            user_agent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 255) : null,
          })
          .then(({ error: insErr }) => {
            if (insErr) console.warn("[scan] account scan save failed", insErr);
          });
      }
      // Only reveal the result once the user has finished (or skipped) the
      // bridge-fit quiz. Otherwise the analyzing step stays put and shows a
      // "scan finished — submit or skip" hint.
      if (bridgeQuizDoneRef.current) {
        setStep(user ? "result-sent" : "result");
      } else {
        pendingResultRef.current = { measurements: m, frame: f };
        setAnalyzingReady(true);
      }
      return true;
    } catch (err) {
      const isMeasurement = err instanceof MeasurementError;
      const msg = err instanceof Error ? err.message : "Calculation failed.";
      const kind = isMeasurement ? err.kind : "unknown";
      setMeasurements(null);
      setRecommendation(null);
      setFaceShape(null);
      setErrorMsg(msg);
      setErrorKind("recoverable");
      pushEvent("scan_error", { error_type: "calculation", reason: kind });
      // CLARITY EVENT: scan_error
      claritySet("scan_error_type", "calculation");
      clarityEvent("scan_error");
      return false;
    }
  };

  // Called when the user submits or skips the in-flight bridge-fit quiz.
  const finishBridgeQuiz = (submitted: boolean) => {
    setBridgeQuizDone(true);
    bridgeQuizDoneRef.current = true;
    pushEvent("bridge_quiz_completed", {
      submitted,
      slipping: bridgeAnswersRef.current.slipping,
      marks: bridgeAnswersRef.current.marks,
      lashes: bridgeAnswersRef.current.lashes,
    });
    // If the scan already completed while the user was answering, recompute
    // the recommendation with the fresh answers and reveal the result.
    const pending = pendingResultRef.current;
    if (pending) {
      const r = getRecommendation(
        pending.measurements.faceWidthMm,
        pending.measurements.noseWidthMm,
        submitted ? bridgeAnswersRef.current : null,
      );
      setRecommendation(r);
      pendingResultRef.current = null;
      setStep(user ? "result-sent" : "result");
    }
  };

  const handleCaptured = async (f: CapturedFrame) => {
    setFrame(f);
    setAutoFallback(null);
    setPrefillPoints(null);
    setStep("analyzing");

    // Stabilized capture path: the camera step already collected 30+ pose-
    // and card-gated frames over 3 s and selected the median sample. Skip
    // the server roundtrip and the manual annotate step entirely.
    if (f.stabilized) {
      const { cardCorners, faceEdges, frameCount } = f.stabilized;
      pushEvent("scan_stabilized_used", { frame_count: frameCount });
      if (runCalculate(f, cardCorners[0], cardCorners[1], faceEdges[0], faceEdges[1])) {
        return;
      }
      // Fall through to server detection if median sample failed validation.
    }



    // Primary path: server-side detection via Gemini 2.5 Pro Vision.
    // We send the captured JPEG + native dims; server returns pixel coords
    // for card corners and face edges. We pre-fill the annotate step so the
    // user can verify/fine-tune the dots before we compute the measurement.
    try {
      const { data, error } = await supabase.functions.invoke("fit-scan-detect", {
        body: { image: f.dataUrl, width: f.width, height: f.height },
      });
      if (error) throw error;
      if (data?.glassesDetected === true) {
        pushEvent("scan_error", { error_type: "glasses_detected" });
        // CLARITY EVENT: scan_error
        claritySet("scan_error_type", "glasses_detected");
        clarityEvent("scan_error");
        setErrorMsg(tFit(lang, "page.err_glasses"));
        setErrorKind("recoverable");
        setStep("welcome");
        return;
      }
      if (data?.card?.left && data?.card?.right && data?.face?.left && data?.face?.right) {
        const conf = typeof data.confidence === "number" ? data.confidence : 0.5;
        pushEvent("scan_server_detected", { confidence: conf, model: data.model });
        const c1: Point = { x: data.card.left.x, y: data.card.left.y };
        const c2: Point = { x: data.card.right.x, y: data.card.right.y };
        const f1: Point = { x: data.face.left.x, y: data.face.left.y };
        const f2: Point = { x: data.face.right.x, y: data.face.right.y };
        // When the model is highly confident in the temple/ear landmarks,
        // skip the manual annotate step and compute the measurement directly.
        // The user can still retake the scan if the result looks wrong.
        if (conf >= 0.85 && runCalculate(f, c1, c2, f1, f2)) {
          pushEvent("scan_auto_skipped_annotate", { confidence: conf });
          return;
        }
        setPrefillPoints({ card: [c1, c2], face: [f1, f2] });
        setStep("annotate");
        return;
      }
      pushEvent("scan_server_fallback", { reason: "empty_response" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("fit-scan-detect failed, falling back to client", msg);
      pushEvent("scan_server_fallback", { reason: "network_or_error" });
    }

    // Server detection failed — fall back to client-side prefill so the user
    // still sees suggested dot positions on face edges (and, when possible,
    // card corners) and only needs to fine-tune.
    try {
      const faceLeft = f.landmarks?.[LANDMARKS.faceLeftTemple];
      const faceRight = f.landmarks?.[LANDMARKS.faceRightTemple];
      const forehead = f.landmarks?.[LANDMARKS.forehead];
      let faceEdges: [Point, Point] | null = null;
      if (faceLeft && faceRight) {
        // MediaPipe temple landmarks sit on the visible face contour, which is
        // ~10–12% narrower than the actual head/skull silhouette where eyewear
        // temple tips rest. Expand outward so the prefill matches the widest
        // point at temple height (what the user expects for frame width).
        const cx = ((faceLeft.x + faceRight.x) / 2) * f.width;
        const halfW = Math.abs((faceRight.x - faceLeft.x) * f.width) / 2;
        const expanded = halfW * 1.12;
        const yMid = ((faceLeft.y + faceRight.y) / 2) * f.height;
        faceEdges = [
          { x: Math.max(0, cx - expanded), y: yMid },
          { x: Math.min(f.width, cx + expanded), y: yMid },
        ];
      }

      let cardCorners: [Point, Point] | null = null;
      if (f.canvas && forehead && faceLeft && faceRight) {
        // Forehead band ROI: a horizontal strip above the brow, wider than the face.
        const faceWpx = Math.abs((faceRight.x - faceLeft.x) * f.width);
        const cx = ((faceLeft.x + faceRight.x) / 2) * f.width;
        const roiW = Math.min(f.width, faceWpx * 1.6);
        const roiH = Math.max(60, faceWpx * 0.45);
        const foreheadY = forehead.y * f.height;
        const roi = {
          x: Math.max(0, cx - roiW / 2),
          y: Math.max(0, foreheadY - roiH * 1.1),
          w: roiW,
          h: roiH,
        };
        const det = detectCardCornersInRegion(f.canvas, roi, f.width, f.height);
        if (det && det.confidence >= 0.3) {
          cardCorners = det.corners;
        }
      }

      if (faceEdges) {
        // If card not auto-detected, seed corners near the top of the forehead band
        // so user only needs to drag them onto the actual card edges.
        if (!cardCorners && forehead) {
          const faceWpx = Math.abs((faceRight!.x - faceLeft!.x) * f.width);
          const cx = ((faceLeft!.x + faceRight!.x) / 2) * f.width;
          const yGuess = Math.max(0, forehead.y * f.height - faceWpx * 0.35);
          cardCorners = [
            { x: cx - faceWpx * 0.45, y: yGuess },
            { x: cx + faceWpx * 0.45, y: yGuess },
          ];
        }
        if (cardCorners) {
          pushEvent("scan_client_prefilled", { auto_card: cardCorners ? 1 : 0 });
          setPrefillPoints({ card: cardCorners, face: faceEdges });
          setAutoFallback("no_edge");
          setStep("annotate");
          return;
        }
      }
    } catch (err) {
      console.warn("[scan] client prefill failed", err);
    }

    setAutoFallback("no_edge");
    setStep("annotate");
  };

  const handleCalculate = ([c1, c2]: [Point, Point], [f1, f2]: [Point, Point]) => {
    if (!frame) return;
    if (!runCalculate(frame, c1, c2, f1, f2)) {
      toast.error(tFit(lang, "email.toast_meas_rejected"), { description: errorMsg || tFit(lang, "email.toast_meas_failed") });
    }
  };

  const handleUpload = async (file: File) => {
    pushEvent("fit_scan_upload_start", { size: file.size });
    setErrorMsg(null);
    setErrorKind(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("read_failed"));
        reader.readAsDataURL(file);
      });
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("decode_failed"));
        im.src = dataUrl;
      });
      // Cap the long edge at 1600 px to keep upload payload reasonable for
      // the Gemini detect call and to match the live-capture frame size.
      const MAX_EDGE = 1600;
      const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas_unavailable");
      ctx.drawImage(img, 0, 0, w, h);
      const outUrl = canvas.toDataURL("image/jpeg", 0.9);
      handleCaptured({
        dataUrl: outUrl,
        width: w,
        height: h,
        landmarks: [],
        canvas,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[fit-scan] upload failed", msg);
      pushEvent("fit_scan_upload_error", { reason: msg });
      setErrorMsg("We couldn't read that image. Try a different photo (JPG or PNG, face front-on).");
      setErrorKind("recoverable");
      setStep("welcome");
    }
  };

  const handleError = (
    msg: string,
    kind: "recoverable" | "unsupported" = "recoverable",
    cameraErr?: CameraErrorType,
  ) => {
    setErrorMsg(msg);
    setErrorKind(kind);
    setCameraErrorType(cameraErr ?? null);
    setStep("welcome");
  };

  const blockingMessage = !secureCtx
    ? tFit(lang, "page.err_insecure")
    : !supported
      ? tFit(lang, "page.err_no_camera")
      : null;

  return (
    <>
      <SEO
        title={tFit(lang, "seo.title")}
        description={tFit(lang, "seo.desc")}
        lang={lang}
        path="/fit"
        noindex={lang !== "en" && lang !== "de"}
        jsonLd={lang === "de" ? FIT_JSONLD_DE : lang === "en" ? FIT_JSONLD : undefined}
      />

      <Navbar />

      <main className="bg-background text-foreground" style={{ minHeight: "100vh" }}>
        <style>{`
          @media (max-width: 767px) {
            .scan-camera { aspect-ratio: 3/4; width: 100%; max-height: calc(100svh - 220px); }
            .scan-result-number { font-size: 48px; }
            .scan-cta-primary > a:first-child { position: sticky; bottom: 16px; z-index: 10; }
            .scan-tips-accordion { font-size: 13px; }
            .scan-fallback-banner { padding: 16px 18px !important; }
            .scan-fallback-banner span:last-child { font-size: 1rem !important; }
            .scan-like-this { display: none !important; }
          }
          /* Mobile full-bleed camera shell */
          .scan-mobile-shell {
            position: fixed;
            inset: 0;
            background: #000;
            z-index: 80;
            display: flex;
            flex-direction: column;
          }
          .scan-mobile-camera {
            position: relative;
            flex: 1 1 auto;
            overflow: hidden;
          }
          .scan-mobile-topbar {
            position: absolute;
            top: calc(12px + env(safe-area-inset-top, 0px));
            left: 12px;
            right: 12px;
            display: flex;
            justify-content: space-between;
            gap: 8px;
            pointer-events: none;
            z-index: 2;
          }
          .scan-mobile-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 5px 10px;
            border-radius: 999px;
            background: rgba(0,0,0,0.55);
            border: 1px solid rgba(255,255,255,0.12);
            color: rgba(255,255,255,0.9);
            font-family: 'Barlow', sans-serif;
            font-size: 11px;
            letter-spacing: 0.12em;
            text-transform: uppercase;
            backdrop-filter: blur(8px);
          }
          .scan-mobile-pill-muted { color: ${MUTED}; }
          .scan-mobile-countdown {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            font-family: 'Cormorant Garamond', serif;
            font-size: 9rem;
            font-weight: 300;
            color: ${GOLD};
            text-shadow: 0 4px 32px rgba(0,0,0,0.7);
            pointer-events: none;
            z-index: 3;
          }
          .scan-mobile-controls {
            flex: 0 0 auto;
            padding: 14px 16px calc(20px + env(safe-area-inset-bottom, 0px));
            background: linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.88) 35%, #000 100%);
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 14px;
          }
          .scan-status-row {
            display: flex;
            flex-wrap: wrap;
            justify-content: center;
            gap: 6px 8px;
            width: 100%;
            max-width: 460px;
          }
          .scan-status-chip {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 6px 10px;
            min-height: 28px;
            border-radius: 999px;
            background: rgba(0,0,0,0.6);
            border: 1px solid rgba(255,255,255,0.14);
            color: rgba(255,255,255,0.92);
            font-family: 'Barlow', sans-serif;
            font-size: 11px;
            letter-spacing: 0.12em;
            text-transform: uppercase;
            backdrop-filter: blur(8px);
          }
          .scan-status-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            flex-shrink: 0;
          }
          .scan-stabilize-bar {
            width: 100%;
            max-width: 460px;
            padding: 10px 12px;
            border-radius: 10px;
            background: rgba(8,8,7,0.78);
            border: 1px solid ${GOLD};
            color: #fff;
            font-family: 'Barlow', sans-serif;
            display: flex;
            flex-direction: column;
            gap: 6px;
          }
          .scan-stabilize-head {
            display: flex;
            justify-content: space-between;
            font-size: 0.78rem;
          }
          .scan-stabilize-track {
            width: 100%;
            height: 5px;
            border-radius: 999px;
            background: rgba(255,255,255,0.18);
            overflow: hidden;
          }
          .scan-stabilize-fill {
            height: 100%;
            background: ${GOLD};
            transition: width 120ms linear;
          }
          .scan-diag {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin-top: 6px;
            padding-top: 6px;
            border-top: 1px solid rgba(255,255,255,0.12);
            font-family: Barlow, sans-serif;
            font-size: 0.7rem;
            color: rgba(255,255,255,0.85);
          }
          .scan-diag-reason {
            color: ${GOLD};
            font-weight: 600;
          }
          .scan-diag-grid {
            display: flex;
            flex-wrap: wrap;
            gap: 4px 10px;
            font-variant-numeric: tabular-nums;
          }
          .scan-diag-grid b {
            color: #fff;
            font-weight: 600;
          }
          .scan-shutter {
            width: 96px;
            height: 96px;
            min-width: 96px;
            min-height: 96px;
            border-radius: 50%;
            background: rgba(0,0,0,0.42);
            border: 3px solid ${GOLD};
            padding: 0;
            appearance: none;
            -webkit-appearance: none;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            flex: 0 0 auto;
            align-self: center;
            transition: transform 120ms ease;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
            box-shadow: 0 0 0 1px rgba(255,255,255,0.12), 0 12px 28px rgba(0,0,0,0.42);
            position: relative;
            z-index: 6;
            visibility: visible;
          }
          .scan-shutter:active { transform: scale(0.94); }
          .scan-shutter:disabled { opacity: 0.45; cursor: not-allowed; }
          .scan-shutter-inner {
            display: block;
            width: 72px;
            height: 72px;
            border-radius: 50%;
            background: ${GOLD};
            box-shadow: inset 0 1px 0 rgba(255,255,255,0.35), 0 0 18px rgba(202,164,73,0.38);
          }
          .scan-mobile-secondary {
            display: flex;
            align-items: center;
            gap: 8px;
            font-family: 'Barlow', sans-serif;
            font-size: 12px;
            letter-spacing: 0.16em;
            text-transform: uppercase;
          }
          .scan-mobile-secondary button,
          .scan-mobile-secondary a {
            background: transparent;
            border: 1px solid rgba(255,255,255,0.18);
            border-radius: 999px;
            color: ${MUTED};
            text-decoration: none;
            cursor: pointer;
            padding: 12px 18px;
            min-height: 44px;
            display: inline-flex;
            align-items: center;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
          }
          .scan-mobile-secondary button:disabled { opacity: 0.4; cursor: not-allowed; }
        `}</style>
         <div id="fit-scan-panel" className="min-h-[1200px] md:min-h-[1050px] px-5 sm:px-8 lg:px-16 py-12 sm:py-20">
           <div className={`${step === "welcome" ? "max-w-4xl" : "max-w-xl"} mx-auto`}>
            {
              <>

                {step === "welcome" && (blockingMessage || errorMsg) && (
                  <div
                    role="alert"
                    style={{
                      marginBottom: 28,
                      padding: "20px 22px",
                      border: `1px solid ${blockingMessage ? "rgba(255,255,255,0.14)" : "rgba(239,68,68,0.45)"}`,
                      borderRadius: 8,
                      background: "rgba(255,255,255,0.02)",
                      fontFamily: "Barlow, sans-serif",
                    }}
                  >
                    <div
                      style={{
                        color: blockingMessage ? GOLD : "#fca5a5",
                        fontSize: "0.7rem",
                        letterSpacing: "0.18em",
                        textTransform: "uppercase",
                        marginBottom: 8,
                      }}
                    >
                      {blockingMessage ? tFit(lang, "page.err_unavailable") : tFit(lang, "page.err_didnt_complete")}
                    </div>
                    <p style={{ color: "hsl(var(--cream-dim))", fontSize: "0.92rem", fontWeight: 300, lineHeight: 1.55, margin: 0 }}>
                      {blockingMessage || errorMsg}
                    </p>
                    {/* Manual fallback — the only path left when the camera
                        cannot work (permissions, no device, in-app browsers). */}
                    {cameraErrorType ? (
                      <button
                        type="button"
                        onClick={() => {
                          pushEvent("scan_error", { error_type: cameraErrorType, source: "camera_error" });
                          claritySet("scan_error_type", cameraErrorType);
                          // CLARITY EVENT: scan_error — this tag marks the manual
                          // fallback escape hatch, not just any error occurrence.
                          claritySet("scan_error_source", "camera_error");
                          clarityEvent("scan_error");
                           navigate(lang === "de" ? "/de/fit/manual" : localePath(lang, "/fit/manual"));
                        }}
                        style={{
                          display: "block",
                          width: "100%",
                          marginTop: 14,
                          background: "transparent",
                          border: "1px solid #CAA449",
                          color: "#CAA449",
                          fontFamily: "Barlow, sans-serif",
                          fontSize: "0.72rem",
                          padding: "15px 20px",
                          letterSpacing: "0.18em",
                          textTransform: "uppercase",
                          cursor: "pointer",
                          minHeight: 48,
                        }}
                      >
                        {tFit(lang, "camera.manual_link")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => navigate(hrefFor("fit", lang))}
                        style={{
                          display: "block",
                          width: "100%",
                          marginTop: 14,
                          background: "transparent",
                          border: "1px solid hsl(var(--border))",
                          color: "hsl(var(--cream-dim))",
                          fontFamily: "Barlow, sans-serif",
                          fontSize: "0.72rem",
                          padding: "15px 20px",
                          letterSpacing: "0.18em",
                          textTransform: "uppercase",
                          cursor: "pointer",
                          minHeight: 48,
                        }}
                      >
                        {tFit(lang, "camera.manual_cta")}
                      </button>
                    )}
                    {!blockingMessage && errorMsg && (
                      <div
                        style={{
                          marginTop: 14,
                          padding: "12px 16px",
                          borderRadius: 6,
                          background: "rgba(202,164,73,0.06)",
                          border: `1px solid rgba(202,164,73,0.25)`,
                        }}
                      >
                        <div
                          style={{
                            color: GOLD,
                            fontSize: "0.7rem",
                            letterSpacing: "0.1em",
                            textTransform: "uppercase",
                            marginBottom: 8,
                          }}
                        >
                          {tFit(lang, "page.err_before_retry")}
                        </div>
                        <ul
                          style={{
                            margin: 0,
                            paddingLeft: 16,
                            color: "hsl(var(--cream-dim))",
                            fontSize: "0.85rem",
                            lineHeight: 1.6,
                          }}
                        >
                          <li>{tFit(lang, "page.err_tip1")}</li>
                          <li>{tFit(lang, "page.err_tip2")}</li>
                          <li>{tFit(lang, "page.err_tip3")}</li>
                        </ul>
                      </div>
                    )}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 16 }}>
                      {!blockingMessage && errorKind === "recoverable" && (
                        <button
                          onClick={retryScan}
                          style={{
                            background: GOLD,
                            color: BG,
                            fontFamily: "Barlow, sans-serif",
                            fontWeight: 500,
                            fontSize: "0.7rem",
                            padding: "12px 20px",
                            letterSpacing: "0.2em",
                            textTransform: "uppercase",
                            border: "none",
                            cursor: "pointer",
                          }}
                        >
                          {tFit(lang, "page.err_try_again")}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {step === "welcome" && fitLensMeasurements && (
                  <div
                    className="mb-6 rounded-sm border p-5"
                    style={{ borderColor: "rgba(202,164,73,0.45)", background: "rgba(202,164,73,0.07)" }}
                  >
                    <p
                      className="mb-3 text-[12px] uppercase tracking-[0.22em]"
                      style={{ color: GOLD, fontFamily: "Barlow, sans-serif" }}
                    >
                      {lang === "de" ? "Maße empfangen" : "Measurements received"}
                    </p>
                    <ul className="mb-4 grid gap-1 text-[14px]" style={{ color: "#EFE9DF" }}>
                      {(Object.keys(fitLensMeasurements) as MeasurementKey[]).map((k) => (
                        <li key={k} className="flex justify-between gap-4">
                          <span style={{ opacity: 0.75 }}>{MEASUREMENT_RANGES[k].label}</span>
                          <span className="font-mono">{fitLensMeasurements[k]} mm</span>
                        </li>
                      ))}
                    </ul>
                    <FitLensEmailCapture
                      lang={lang}
                      measurements={fitLensMeasurements}
                      device={isMobile ? "mobile" : "desktop"}
                    />
                    {lang === "de" ? (
                      fitLensMeasurements.faceWidth != null && fitLensMeasurements.faceWidth >= 155 && fitLensMeasurements.faceWidth <= 161 ? (
                        <div className="flex flex-col gap-3">
                          <p className="font-display text-xl text-woolet-white">Passt: Woolet 007 oder 009 mit 158 mm</p>
                          <DeReservationCta source="fit_result" />
                          <Link to="/de/kollektion" className="font-body text-sm text-primary underline underline-offset-4">Kollektion ansehen</Link>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-3">
                          <p className="font-display text-xl text-woolet-white">Für dich: Maßanfertigung von 145 bis 160 mm</p>
                          <Link to="/de/bespoke" className="inline-flex min-h-12 items-center justify-center bg-primary px-5 py-3 font-body text-[12px] uppercase tracking-[0.2em] text-background">Maßanfertigung ansehen</Link>
                        </div>
                      )
                    ) : (
                      <Link to={`/${lang}/bespoke/configurator`} className="inline-flex items-center justify-center border px-5 py-3 text-[12px] uppercase tracking-[0.2em]" style={{ borderColor: GOLD, color: GOLD, fontFamily: "Barlow, sans-serif" }}>Use these in bespoke</Link>
                    )}
                  </div>
                )}
                {step === "welcome" && (
                  <WelcomeStep
                    lang={lang}
                    onStart={startScan}
                    disabled={!!blockingMessage}
                    isMobile={isMobile}
                    caseContext={caseContext}
                    onCaseEntered={(caseNo) => {
                      const ctx: BespokeScanContext = { caseNo, verified: false };
                      setCaseContext(ctx);
                      writeScanContext(ctx);
                    }}
                    onFitLensOpen={() => {
                      // Fresh run: drop the previous card so nothing older can
                      // linger on screen while the new scan is in progress.
                      fitLensOpenedAtRef.current = Date.now();
                      setFitLensMeasurements(null);
                    }}
                  />

                )}
                {step === "camera" && (
                  <CameraStep
                    key={retryCount}
                    lang={lang}
                    onCaptured={handleCaptured}
                    onError={handleError}
                    isMobile={isMobile}
                  />
                )}
                {step === "analyzing" && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
                    <AnalyzingStep previewUrl={frame?.dataUrl} lang={lang} />
                    {!bridgeQuizDone && (
                      <BridgeQuizStep
                        lang={lang}
                        answers={bridgeAnswers}
                        onChange={setBridgeAnswers}
                        onSubmit={() => finishBridgeQuiz(true)}
                        onSkip={() => finishBridgeQuiz(false)}
                        analyzingReady={analyzingReady}
                      />
                    )}
                    {bridgeQuizDone && analyzingReady === false && (
                      <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
                        {lang === "de" ? "Danke - die Messung wird abgeschlossen..." : "Thanks — finishing the measurement…"}
                      </div>
                    )}
                  </div>
                )}
                {step === "annotate" && frame && (
                  <AnnotateStep frame={frame} onCalculate={handleCalculate} onRetake={() => setStep("camera")} fallbackReason={autoFallback} initialCard={prefillPoints?.card ?? null} initialFace={prefillPoints?.face ?? null} lang={lang} />
                )}
                {(step === "result" || step === "result-sent") && measurements && recommendation && (
                  <>
                    {step === "result-sent" ? (
                      <ResultSentStep
                        email={capturedEmail}
                        lang={lang}
                        faceWidthMm={measurements.faceWidthMm}
                        noseWidthMm={measurements.noseWidthMm}
                        pdMm={measurements.pdMm}
                        recommendation={recommendation}
                      />

                    ) : (
                      <div style={{ position: "relative", overflow: "hidden" }}>
                        <div
                          aria-hidden={!emailCaptured}
                          style={{
                            filter: emailCaptured ? "none" : "blur(28px) saturate(0.6)",
                            pointerEvents: emailCaptured ? "auto" : "none",
                            userSelect: emailCaptured ? "auto" : "none",
                            transition: "filter 250ms ease",
                            transform: emailCaptured ? "none" : "scale(1.04)",
                          }}
                        >
                          <ResultStep measurements={measurements} recommendation={recommendation} faceShape={faceShape} onRetake={goWelcome} lang={lang} quizNote={quizReconcileNote} />
                        </div>
                        {!emailCaptured && (
                          <>
                            {/* Opaque scrim so the rendered numbers cannot be read even on high-DPR screens. */}
                            <div
                              aria-hidden
                              style={{
                                position: "absolute",
                                inset: 0,
                                background:
                                  "linear-gradient(180deg, rgba(8,8,7,0.85) 0%, rgba(8,8,7,0.95) 40%, rgba(8,8,7,0.98) 100%)",
                                pointerEvents: "none",
                              }}
                            />
                            <div
                              style={{
                                position: "absolute",
                                inset: 0,
                                display: "flex",
                                alignItems: "flex-start",
                                justifyContent: "center",
                                padding: "2.5rem 0.25rem 1rem",
                                pointerEvents: "none",
                              }}
                            >
                              <div style={{ width: "100%", maxWidth: 460, pointerEvents: "auto" }}>
                                <EmailGateStep
                                  faceWidthMm={measurements.faceWidthMm}
                                  noseWidthMm={measurements.noseWidthMm}
                                  confidence={measurements.confidence}
                                  recommendation={recommendation}
                                  device={isMobile ? "mobile" : "desktop"}
                                  lang={lang}
                                  onSubmitted={(submittedEmail) => {
                                    setCapturedEmail(submittedEmail);
                                    setEmailCaptured(true);
                                    setStep("result-sent");
                                  }}
                                />
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </>
            }



          </div>
        </div>

        <div className="px-5 sm:px-8 lg:px-16 pb-10 sm:pb-16">
          {lang === "en" && FITLENS_ENABLED && <FitToolContent />}
          <div className="max-w-2xl mx-auto">
            <RelatedGuides variant="dark" lang={lang === "de" ? "de" : "en"} />
          </div>
        </div>

        {/* Closing CTA — the page must never end on an empty dark block */}
        <section
          className="px-5 sm:px-8 lg:px-16 py-14 sm:py-20"
          style={{ borderTop: "1px solid rgba(240,236,228,0.08)", background: "rgba(202,164,73,0.04)" }}
        >
          <div className="max-w-2xl mx-auto text-center flex flex-col items-center gap-5">
            <h2
              className="font-display text-woolet-white"
              style={{ fontSize: "clamp(1.6rem, 3vw, 2.2rem)", fontWeight: 300, lineHeight: 1.1, margin: 0 }}
            >
              {lang === "de" ? "Gesicht messen in " : "Measure your face in "}
              <em className="italic" style={{ color: GOLD, fontStyle: "italic" }}>{lang === "de" ? "60 Sekunden" : "60 seconds"}</em>
            </h2>
            <p
              style={{
                margin: 0,
                maxWidth: 520,
                fontFamily: "Barlow, sans-serif",
                fontWeight: 300,
                fontSize: "0.95rem",
                lineHeight: 1.6,
                color: MUTED,
              }}
            >
              {lang === "de" ? "Gesichtsbreite, Steg und PD per Kamera - danach empfehlen wir 007, 009 oder Maßanfertigung (145–160 mm)." : "Face width, bridge and PD from your camera — then we route you to 007, 009 or bespoke (145–160 mm)."}
            </p>
            <button
              type="button"
              onClick={() => {
                document.getElementById("fit-scan-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
                pushEvent("fit_closing_cta_click", { lang });
              }}
              style={{
                background: GOLD,
                color: BG,
                fontFamily: "Barlow, sans-serif",
                fontWeight: 500,
                fontSize: "0.78rem",
                padding: "18px 32px",
                letterSpacing: "0.22em",
                textTransform: "uppercase",
                border: "none",
                borderRadius: 2,
                cursor: "pointer",
              }}
            >
              {tFit(lang, "welcome.cta_fitlens")}
            </button>
          </div>
        </section>
      </main>

      <Footer />
    </>
  );
}

