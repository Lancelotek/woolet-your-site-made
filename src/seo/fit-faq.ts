/**
 * Fit-tool-page FAQ + result bands.
 * React/DOM-free so the SSR metadata bundle can import it.
 * Shared by:
 *   - src/components/FitToolContent.tsx (visible UI)
 *   - src/seo/metadata.ts (prerendered FAQPage JSON-LD + noscript body)
 */
import { BRIDGE_FIT_FAQ } from "@/content/bridgeFit";

export type FitFaqItem = { q: string; a: string };

const FIT_BRIDGE_FAQ = BRIDGE_FIT_FAQ.map((item) =>
  item.q === "Why do my glasses sit high on my nose?"
    ? {
        ...item,
        a: "The bridge is narrower than your nose. Instead of resting along the sides of the nose, the frame touches at two pinch points and leaves a gap above them. Compare your current frame's fit with Woolet's 25 mm keyhole bridge before choosing a size.",
      }
    : item,
);

export const FIT_FAQ: FitFaqItem[] = [
  {
    q: "How can I find my Woolet size without a camera?",
    a: "Use the tape-measure guide at /en/fit/manual for a recommendation from your actual temple-to-temple width. If you do not have a tape measure, the quick fit quiz at /en/fit/quick gives you an estimated starting size from five short questions.",
  },
  {
    q: "How does manual measurement work?",
    a: "Hold a soft tape measure horizontally from temple to temple, just in front of your ears and level with your eyebrows. Enter the number in centimetres or inches at /en/fit/manual to see whether the 158 mm signature frame or Bespoke is the right path.",
  },
  {
    q: "How does the quick fit quiz work?",
    a: "Answer five questions at /en/fit/quick about your hat size, nose width and current frames. It takes no camera or measuring tools and provides an estimated recommendation; use the tape-measure guide when you want to base the result on your actual face width.",
  },
  {
    q: "Do I need to download an app or create an account?",
    a: "No. Both the tape-measure guide and the quick fit quiz run in your browser. There is nothing to install and no account or appointment is required.",
  },
  {
    q: "Which option should I choose?",
    a: "Choose /en/fit/manual if you have a soft tape measure, or string and a ruler, because it uses your real measurement. Choose /en/fit/quick if you want a fast estimate without any tools.",
  },
  {
    q: "What if I am outside the standard range?",
    a: "A face width of 155–161 mm matches the signature 158 mm Woolet 007 or 009. From 145–154 mm, Bespoke can be built to your width within its 145–160 mm range. Above 161 mm there is no stock or Bespoke frame yet; email support@woolet.co and we will advise.",
  },
  ...FIT_BRIDGE_FAQ,
];

export const FIT_FAQ_DE: FitFaqItem[] = [
  {
    q: "Wie finde ich meine Woolet Größe ohne Kamera?",
    a: "Nutze die Anleitung mit Maßband unter /de/fit/manual für eine Empfehlung auf Basis deiner tatsächlichen Gesichtsbreite von Schläfe zu Schläfe. Ohne Maßband liefert das Schnell-Quiz unter /de/fit/quick mit fünf kurzen Fragen eine erste Größenschätzung.",
  },
  {
    q: "Wie funktioniert das manuelle Messen?",
    a: "Halte ein weiches Maßband waagerecht von Schläfe zu Schläfe, direkt vor den Ohren und auf Höhe der Augenbrauen. Trage den Wert in Zentimetern unter /de/fit/manual ein, um zu sehen, ob die 158 mm Signature-Fassung oder eine Maßanfertigung passt.",
  },
  {
    q: "Wie funktioniert das Schnell-Quiz?",
    a: "Beantworte unter /de/fit/quick fünf Fragen zu Hutgröße, Nasenbreite und deiner aktuellen Brille. Du brauchst weder Kamera noch Messwerkzeug. Das Ergebnis ist eine Schätzung; mit dem Maßband misst du deine tatsächliche Gesichtsbreite.",
  },
  {
    q: "Brauche ich eine App oder ein Konto?",
    a: "Nein. Die Anleitung mit Maßband und das Schnell-Quiz funktionieren direkt im Browser. Du musst nichts installieren und brauchst weder ein Konto noch einen Termin.",
  },
  {
    q: "Welche Option sollte ich wählen?",
    a: "Wähle /de/fit/manual, wenn du ein weiches Maßband oder eine Schnur und ein Lineal hast. Wähle /de/fit/quick für eine schnelle Schätzung ohne Hilfsmittel.",
  },
  {
    q: "Was gilt außerhalb des Standards?",
    a: "Bei 155–161 mm Gesichtsbreite passen Woolet 007 oder 009 mit 158 mm Front. Bei 145–154 mm ist eine Maßanfertigung im Bereich von 145–160 mm möglich. Über 161 mm gibt es noch keine Standard- oder Maßfassung; schreibe an support@woolet.co, damit wir dich beraten können.",
  },
];

export const FIT_BANDS: { range: string; verdict: string; size: string }[] = [
  { range: "Under 145 mm", verdict: "Narrow to average — mainstream frames fit you", size: "Not a Woolet fit" },
  { range: "145–154 mm", verdict: "Wider than average, narrower than our signature", size: "Bespoke, built to your millimetre" },
  { range: "155–161 mm", verdict: "Signature range — the frame is designed for this", size: "158 mm — Woolet 007 or 009" },
  { range: "Above 161 mm", verdict: "Above the signature fit band", size: "No stock or bespoke frame yet - email support@woolet.co and we will advise" },
];
