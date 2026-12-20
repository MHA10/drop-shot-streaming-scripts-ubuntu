/**
 * Button → court correction, for buttons mounted on the wrong court.
 *
 * ── IN SIMPLE WORDS ──
 * Each highlight button sends the court ID it was flashed with. If the
 * installers put Court 2's button on Court 1, every press on Court 1 arrives as
 * a Court 2 press. Rather than re-flash or re-mount the buttons, a box can say
 * "a press that says Court 2 really came from Court 1":
 *
 *   HIGHLIGHT_BUTTON_COURT_MAP='{"<id the button sends>":"<court it is mounted on>"}'
 *
 * Two swapped buttons need both directions: {"c2":"c1","c1":"c2"}.
 *
 * ── LIST ONLY THE BUTTONS THAT ARE WRONG ──
 * - Unset or empty → nothing is remapped; every press goes to the court it
 *   sends. That is the normal state of a correctly installed venue.
 * - A court missing from the map passes straight through. Never add a court
 *   that is already right ("c3":"c3"): it is dropped as a no-op anyway, and it
 *   hides which buttons are actually swapped.
 * - Example, Padel One (Dec 2026): Courts 1 and 2 swapped, Court 3 correct →
 *   two entries, Court 3 not listed.
 *
 * ── BUSINESS RULES ──
 * - BUTTON presses only. A court's scoreboard uses the same court ID and is
 *   wired to the right court, so scores and names are never remapped.
 * - Every box at the venue must carry the same map: the mesh is shared, so
 *   every box hears every court's button.
 * - Applied before routing a press to a running court, so the rest of the
 *   pipeline (cooldown, capture, upload) only ever sees the real court.
 * - Every remapped press is logged, so a stale map left behind after a button is
 *   moved or replaced shows up in the logs.
 */

/**
 * Parse HIGHLIGHT_BUTTON_COURT_MAP. Returns {} for empty input; bad JSON or
 * unusable entries are dropped with a warning instead of failing startup.
 */
export function parseButtonCourtMap(
  raw: string,
  warn: (msg: string) => void = (m) => console.warn(m)
): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warn(
      `[CONFIG] HIGHLIGHT_BUTTON_COURT_MAP is not valid JSON; ignoring it (${
        error instanceof Error ? error.message : String(error)
      })`
    );
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn(
      '[CONFIG] HIGHLIGHT_BUTTON_COURT_MAP must be a JSON object {"<id the button sends>": "<court it is mounted on>"}; ignoring it'
    );
    return {};
  }
  const out: Record<string, string> = {};
  for (const [sent, mounted] of Object.entries(parsed as Record<string, unknown>)) {
    const from = sent.trim();
    const to = typeof mounted === "string" ? mounted.trim() : "";
    if (!from || !to) {
      warn(`[CONFIG] HIGHLIGHT_BUTTON_COURT_MAP: entry "${sent}" has no usable court; ignoring it`);
      continue;
    }
    if (from === to) continue; // a no-op entry
    out[from] = to;
  }
  return out;
}

/** The court a button press really came from. */
export function resolveButtonCourt(
  map: Record<string, string>,
  sentCourtId: string
): string {
  return map[sentCourtId] ?? sentCourtId;
}
