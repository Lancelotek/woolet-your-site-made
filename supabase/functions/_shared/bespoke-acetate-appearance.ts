// Extra appearance notes for acetates whose name alone renders badly.
// The AI render only sees the colour as text, so a sheet the model keeps
// getting wrong gets a short, literal description here, keyed by stock code.
// Pure TypeScript, no imports: used by Deno and by tests.

const APPEARANCE_BY_CODE: Record<string, string> = {
  // 02.12.2026: "Smoky horn & gold streak" came out as light grey horn.
  // The real sheet (Warren 2026b) is near-black with thin flowing gold streaks.
  A4973008:
    "near-black, almost solid black acetate with thin, flowing, wave-like streaks of warm metallic gold running horizontally through it; no grey, no light horn, the gold streaks are clearly visible against the black",
};

const norm = (v: string | null | undefined) => (v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Literal appearance note for a stock code, or "" when the name is enough. */
export const acetateAppearance = (code: string | null | undefined): string => APPEARANCE_BY_CODE[norm(code)] ?? "";

/** Prompt fragment: `"Name (CODE)"`, plus the appearance note when there is one. */
export const describeAcetate = (label: string, code: string | null | undefined): string => {
  const note = acetateAppearance(code);
  return note ? `"${label}" (${note})` : `"${label}"`;
};
