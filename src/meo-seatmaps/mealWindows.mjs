// MIRROR — copied unchanged from the MEO Desk Portal / Central Dashboard (see
// src/meo-seatmaps/README.md). Copy changes from there; do not edit here.
// Meal voucher time windows — shared by the MEO Desk Portal (paper hand-over)
// and Media Hub (QR generation and the caterer's scan). Media Hub keeps an
// unchanged copy in src/meo-seatmaps/mealWindows.mjs: change it here, then
// copy it over.
//
// A meal can only be handed out, generated or redeemed inside its window, so
// vouchers are never made in advance and never eaten late:
//
//   • MMC — fixed daily times: Lunch 12:00–15:00, Dinner 18:00–21:00.
//   • Stadium Media Cafés — around the match at that stadium that day: from
//     `stadiumBeforeH` (3) hours before kick-off until `stadiumAfterH` (2)
//     hours after it, i.e. about full time. No match there today = no meals.
//     A match can open earlier or later than the rule: `matchBeforeH` maps a
//     match id to its own hours before kick-off (e.g. { M12: 4 }).
//
// Times are Riyadh time (UTC+3, no daylight saving). Windows are half-open:
// [opensAt, closesAt). An MEO admin edits them under Service Modules › Meal
// Vouchers; they are stored on appSettings/theme.mealWindows. Absent fields
// fall back to the defaults below, and `enabled: false` switches every window
// off (meals any time of the day, as before).

export const MEAL_WINDOW_DEFAULTS = Object.freeze({
  enabled: true,
  lunchFrom: '12:00',
  lunchTo: '15:00',
  dinnerFrom: '18:00',
  dinnerTo: '21:00',
  stadiumBeforeH: 3,
  stadiumAfterH: 2,
  matchBeforeH: Object.freeze({}),
})

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/
const TZ_OFFSET_MS = 3 * 3600 * 1000

function validTime(v, fallback) {
  const s = String(v == null ? '' : v).trim()
  const m = HHMM.exec(s)
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : fallback
}

function validHours(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 12 ? n : fallback
}

function validMatchHours(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, v] of Object.entries(raw)) {
    const h = validHours(v, NaN)
    if (/^[A-Za-z0-9_-]{1,40}$/.test(id) && Number.isFinite(h)) out[id] = h
  }
  return out
}

/** Hours before kick-off a stadium café opens for this match. */
export function matchOpensBeforeH(cfg, matchId) {
  const own = cfg && cfg.matchBeforeH && cfg.matchBeforeH[matchId]
  return Number.isFinite(own) ? own : cfg.stadiumBeforeH
}

/** The effective window settings, defaults filled in, bad values replaced. */
export function mealWindowConfig(settings) {
  const raw = (settings && settings.mealWindows) || {}
  const d = MEAL_WINDOW_DEFAULTS
  return {
    enabled: raw.enabled == null ? d.enabled : !!raw.enabled,
    lunchFrom: validTime(raw.lunchFrom, d.lunchFrom),
    lunchTo: validTime(raw.lunchTo, d.lunchTo),
    dinnerFrom: validTime(raw.dinnerFrom, d.dinnerFrom),
    dinnerTo: validTime(raw.dinnerTo, d.dinnerTo),
    stadiumBeforeH: validHours(raw.stadiumBeforeH, d.stadiumBeforeH),
    stadiumAfterH: validHours(raw.stadiumAfterH, d.stadiumAfterH),
    matchBeforeH: validMatchHours(raw.matchBeforeH),
  }
}

/** Today's date in Riyadh (YYYY-MM-DD) at a moment in ms. */
export function riyadhDate(now) {
  return new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10)
}

/** A Riyadh wall-clock time on a date, in ms. */
function at(date, hhmm) {
  return new Date(`${date}T${hhmm}:00+03:00`).getTime()
}

/** "18:00" — a moment in ms as Riyadh wall-clock time. */
export function riyadhClock(ms) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(11, 16)
}

function kickoffMs(match) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(match?.date || ''))) return NaN
  const t = /^(\d{1,2}):(\d{2})$/.exec(String(match?.kickoffTime || '').trim())
  if (!t) return NaN
  return at(match.date, `${String(Math.min(23, Number(t[1]))).padStart(2, '0')}:${t[2]}`)
}

/** The fixed MMC window for a meal on a date, or null for an unknown meal. */
export function mmcMealWindow(cfg, date, meal) {
  if (meal === 'Lunch') return { opensAt: at(date, cfg.lunchFrom), closesAt: at(date, cfg.lunchTo) }
  if (meal === 'Dinner') return { opensAt: at(date, cfg.dinnerFrom), closesAt: at(date, cfg.dinnerTo) }
  return null
}

/**
 * The meal windows at a stadium on a date: one per match played there that
 * day with a kick-off time, earliest first.
 * @param {object[]} matches  ticketMatches docs ({ date, kickoffTime, venueCode, status })
 */
export function stadiumMealWindows(cfg, matches, venueCode, date) {
  const code = String(venueCode || '').trim().toUpperCase()
  if (!code) return []
  return (Array.isArray(matches) ? matches : [])
    .filter((m) => m && m.date === date && String(m.venueCode || '').toUpperCase() === code)
    .map((m) => ({ match: m, ko: kickoffMs(m) }))
    .filter((x) => Number.isFinite(x.ko))
    .sort((a, b) => a.ko - b.ko)
    .map(({ match, ko }) => ({
      matchId: match.id || '',
      kickoffAt: ko,
      opensAt: ko - matchOpensBeforeH(cfg, match.id) * 3600 * 1000,
      closesAt: ko + cfg.stadiumAfterH * 3600 * 1000,
    }))
}

/**
 * Whether a meal can be handed out / generated / redeemed now.
 *
 * @param {object} args
 * @param {object} args.cfg        mealWindowConfig(settings)
 * @param {'mmc'|'stadium'} args.kind
 * @param {string} args.meal       'Lunch' | 'Dinner' | 'Meal'
 * @param {string} [args.venueCode]  stadium code (stadium only)
 * @param {object[]} [args.matches]  ticketMatches docs (stadium only)
 * @param {number} args.now        ms
 * @param {string} [args.date]     the voucher's day; defaults to today
 * @returns {{open: boolean, state: 'off'|'open'|'before'|'after'|'noMatch',
 *            opensAt: number|null, closesAt: number|null, label: string}}
 *   `label` is the window in words ("12:00–15:00"), '' when there is none.
 */
export function mealWindowState({ cfg, kind, meal, venueCode, matches, now, date }) {
  if (!cfg || !cfg.enabled) return { open: true, state: 'off', opensAt: null, closesAt: null, label: '' }
  const today = riyadhDate(now)
  const day = date || today
  const label = (w) => `${riyadhClock(w.opensAt)}–${riyadhClock(w.closesAt)}`
  let windows
  if (kind === 'stadium') {
    windows = stadiumMealWindows(cfg, matches, venueCode, day)
    if (!windows.length) return { open: false, state: 'noMatch', opensAt: null, closesAt: null, label: '' }
  } else {
    const w = mmcMealWindow(cfg, day, meal)
    if (!w) return { open: true, state: 'off', opensAt: null, closesAt: null, label: '' }
    windows = [w]
  }
  const current = windows.find((w) => now >= w.opensAt && now < w.closesAt)
  if (current) return { open: true, state: 'open', opensAt: current.opensAt, closesAt: current.closesAt, label: label(current) }
  const next = windows.find((w) => now < w.opensAt)
  if (next) return { open: false, state: 'before', opensAt: next.opensAt, closesAt: next.closesAt, label: label(next) }
  const last = windows[windows.length - 1]
  return { open: false, state: 'after', opensAt: last.opensAt, closesAt: last.closesAt, label: label(last) }
}

/** A short sentence for a closed window, for desks and clients alike. */
export function mealWindowMessage(meal, state) {
  const name = meal === 'Meal' ? 'Media Café meal' : meal
  if (!state || state.open) return ''
  if (state.state === 'noMatch') return `No match at this stadium today, so no ${name} vouchers.`
  if (state.state === 'before') return `${name} vouchers open at ${state.label.split('–')[0]} (${state.label}).`
  return `${name} vouchers closed at ${state.label.split('–')[1]} (${state.label}).`
}
