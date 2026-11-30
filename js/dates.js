// dates.js — panorama date filter ("any", "latest", or a YYYY-MM range).
// Dates are "YYYY-MM" strings, so plain string comparison orders them correctly.

/** "2016" → "2016-01" (or "2016-12" when end=true); "2016-3" → "2016-03"; "" → null. */
export function normalizeMonth(value, end = false) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  let m = /^(\d{4})$/.exec(s);
  if (m) return `${m[1]}-${end ? '12' : '01'}`;
  m = /^(\d{4})[-/.](\d{1,2})$/.exec(s);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${m[1]}-${m[2].padStart(2, '0')}`;
  throw new Error(`"${s}" is not a valid date — use YYYY or YYYY-MM.`);
}

/** Build a filter from UI values. Throws on invalid input. */
export function makeDateFilter({ mode = 'any', from = '', to = '', history = true } = {}) {
  if (mode !== 'range') return { mode, history };
  const f = normalizeMonth(from, false);
  const t = normalizeMonth(to, true);
  if (f && t && f > t) throw new Error(`Date range is reversed (${f} is after ${t}).`);
  if (!f && !t) return { mode: 'any', history };
  return { mode, from: f, to: t, history };
}

export const inRange = (date, from, to) =>
  Boolean(date) && (!from || date >= from) && (!to || date <= to);

/**
 * Decide which panorama of a location to use.
 * pano: { panoId, panoDate, history?: [{ panoId, date }] }  (history = all dates at this spot)
 * Returns { panoId, panoDate, locked } or null when nothing matches.
 * locked = an older panorama was chosen, so the export must pin its pano id
 * (otherwise GeoGuessr would show the current imagery instead).
 */
export function choosePano(pano, filter) {
  const current = { panoId: pano.panoId, panoDate: pano.panoDate, locked: false };
  if (!filter || filter.mode === 'any') return current;
  const hist = Array.isArray(pano.history) && pano.history.length ? pano.history : null;

  if (filter.mode === 'latest') {
    if (!hist) return current; // the default panorama is the newest one
    let best = null;
    for (const h of hist) if (h.date && (!best || h.date > best.date)) best = h;
    if (!best || !pano.panoDate || best.date <= pano.panoDate || best.panoId === pano.panoId) return current;
    return { panoId: best.panoId, panoDate: best.date, locked: true };
  }

  // range
  if (inRange(pano.panoDate, filter.from, filter.to)) return current;
  if (!filter.history || !hist) return null;
  let best = null;
  for (const h of hist) {
    if (h.panoId !== pano.panoId && inRange(h.date, filter.from, filter.to) && (!best || h.date > best.date)) best = h;
  }
  return best ? { panoId: best.panoId, panoDate: best.date, locked: true } : null;
}
