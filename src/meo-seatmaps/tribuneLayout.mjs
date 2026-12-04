// MIRROR — copied unchanged from the MEO Desk Portal / Central Dashboard (see
// src/meo-seatmaps/README.md). Copy changes from there; do not edit here.
// Media Tribune stadium maps — categories, colours and the layout model.
//
// A stadium's map is generated from its layout PDF by
// scripts/tribune-map/build.mjs into src/lib/tribuneMaps/<CODE>.js. This file
// turns that raw data into desks and seats, and answers the questions the
// Media Tickets tab asks about them. Import-free so it runs under plain Node.
//
// Where the configuration lives (both already admin-write in firestore.rules):
//   appSettings/theme.ticketSeatCategories   { [categoryId]: { color, issuable } }
//       colours and "desks issue tickets here" for every stadium
//   ticketVenues/{code}.seatCategories       { [unitKey]: categoryId }
//       a stadium's re-categorised desks / seats (unit keys below)
//
// Unit keys — stable ids inside one stadium's map:
//   D019      a desk (its seats follow it unless overridden one by one)
//   D019-A    one lettered seat at a desk  →  ticket seat code KAS-MT-D019-A
//   S012      a tribune seat without a desk (F = photo position, X = not in use)

export const SEAT_CATEGORIES = [
  { id: 'desk', name: 'Media Desks', short: 'Desk', color: '#fdd800', issuable: true },
  { id: 'tv', name: 'TV Seats', short: 'TV', color: '#166fb8', issuable: false },
  { id: 'mt', name: 'Media Tribune Seats', short: 'Tribune', color: '#5b8fd6', issuable: false },
  // Photo positions on the tribune go to photographers (see issuableLocals).
  { id: 'photo', name: 'Photo Positions', short: 'Photo', color: '#21c2e3', issuable: true },
  { id: 'tech', name: 'Football Tech Positions', short: 'Tech', color: '#37b24a', issuable: false },
]
// Seats the layout marks as out of use (a red X on the drawing). Not a
// category an admin recolours: it always renders as a blocked seat.
export const CLOSED_CATEGORY = 'blocked'
export const PHOTO_CATEGORY = 'photo'
export const CATEGORY_IDS = SEAT_CATEGORIES.map((c) => c.id)
const BY_ID = Object.fromEntries(SEAT_CATEGORIES.map((c) => [c.id, c]))

// Seat status colours. Reserved / collected / blocked keep the colours the
// desks already work with; `pending` is held for the client-portal workflow.
export const SEAT_STATUS_COLORS = {
  selected: '#065f46',
  reserved: '#ea580c',
  assigned: '#dc2626',
  blocked: '#cbd5e1',
  pending: '#7c3aed',
}

const HEX = /^#[0-9a-f]{6}$/i

export function cleanHex(value, fallback = '') {
  const s = String(value || '').trim()
  return HEX.test(s) ? s.toLowerCase() : fallback
}

/** Black or white, whichever reads better on the colour. */
export function inkOn(hex) {
  const c = cleanHex(hex, '#ffffff')
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#0f172a' : '#ffffff'
}

/**
 * The live categories: defaults with the admin's colours and issuing switches.
 * @param stored appSettings/theme.ticketSeatCategories
 */
export function resolveCategories(stored) {
  return SEAT_CATEGORIES.map((c) => {
    const o = stored && typeof stored === 'object' ? stored[c.id] : null
    const color = cleanHex(o?.color, c.color)
    return { ...c, color, ink: inkOn(color), issuable: typeof o?.issuable === 'boolean' ? o.issuable : c.issuable, defaultColor: c.color }
  })
}

/** The value to store for a set of resolved categories (complete — it replaces the key). */
export function categoriesToStore(categories = []) {
  const out = {}
  for (const c of categories) {
    if (!BY_ID[c.id]) continue
    out[c.id] = { color: cleanHex(c.color, BY_ID[c.id].color), issuable: !!c.issuable }
  }
  return out
}

export function isCategoryId(id) {
  return !!BY_ID[id]
}

// ---- unit keys ------------------------------------------------------------------

const pad3 = (n) => String(n).padStart(3, '0')

export function deskKey(desk) {
  return `D${pad3(desk)}`
}

export function deskSeatKey(desk, letter) {
  return `D${pad3(desk)}-${letter}`
}

/** "MT-D019-A" (a ticket's local seat code) -> "D019-A"; '' for anything else. */
export function unitKeyOfLocal(local) {
  const m = String(local || '').match(/^MT-(D\d{3}-[A-Z])$/)
  return m ? m[1] : ''
}

/** "D019-A" -> "MT-D019-A"; '' for a unit that has no ticket seat code. */
export function localOfUnitKey(key) {
  return /^D\d{3}-[A-Z]$/.test(String(key || '')) ? `MT-${key}` : ''
}

export function parseUnitKey(key) {
  const s = String(key || '')
  let m = s.match(/^D(\d{3})(?:-([A-Z]))?$/)
  if (m) return { kind: m[2] ? 'deskSeat' : 'desk', desk: Number(m[1]), letter: m[2] || '' }
  m = s.match(/^([SFX])(\d{3})$/)
  return m ? { kind: 'seat', prefix: m[1], index: Number(m[2]) } : null
}

/** How a person names the unit: "Desk 019", "Desk 019 · seat A", "Tribune seat S012". */
export function unitLabel(key) {
  const p = parseUnitKey(key)
  if (!p) return String(key || '')
  if (p.kind === 'desk') return `Desk ${pad3(p.desk)}`
  if (p.kind === 'deskSeat') return `Desk ${pad3(p.desk)} · seat ${p.letter}`
  return `${{ S: 'Tribune seat', F: 'Photo position', X: 'Seat' }[p.prefix]} ${key}`
}

// ---- layout model ------------------------------------------------------------------

/**
 * Raw generated map -> { code, name, width, height, backdrop, desks, seats }.
 *   desks: [{ n, key, cat, cx, cy, w, h, rot, seats: [{ letter, key, local, cx, cy, w, h, rot }] }]
 *   seats: [{ key, cat, cx, cy, w, h, rot }]      seats that belong to no desk
 */
export function normalizeLayout(raw) {
  if (!raw || !Array.isArray(raw.desks)) return null
  const desks = raw.desks.map(([n, cat, cx, cy, w, h, rot, seats]) => ({
    n, key: deskKey(n), cat, cx, cy, w, h, rot,
    seats: (seats || []).map(([letter, sx, sy, sw, sh, srot]) => ({
      letter, key: deskSeatKey(n, letter), local: `MT-${deskSeatKey(n, letter)}`, cx: sx, cy: sy, w: sw, h: sh, rot: srot,
    })),
  }))
  const seats = (raw.seats || []).map(([key, cat, cx, cy, w, h, rot]) => ({ key, cat, cx, cy, w, h, rot }))
  return { code: raw.code, name: raw.name || '', source: raw.source || '', width: raw.width, height: raw.height, backdrop: raw.backdrop || '', desks, seats }
}

/** Only well-formed overrides: { unitKey: categoryId }. */
export function cleanOverrides(overrides) {
  const out = {}
  if (!overrides || typeof overrides !== 'object') return out
  for (const [key, cat] of Object.entries(overrides)) {
    if (parseUnitKey(key) && isCategoryId(cat)) out[key] = cat
  }
  return out
}

/** A desk's category: the stadium's override, else what the layout draws. */
export function deskCategory(desk, overrides = {}) {
  return overrides[desk.key] || desk.cat
}

/** A lettered seat's category: its own override, else its desk's. */
export function deskSeatCategory(desk, seat, overrides = {}) {
  return overrides[seat.key] || deskCategory(desk, overrides)
}

/** A desk-less seat's category (an X seat stays closed unless re-categorised). */
export function looseSeatCategory(seat, overrides = {}) {
  return overrides[seat.key] || seat.cat
}

/** The ticket seat code (local) of a desk-less seat used as a photo position. */
export function tribunePhotoLocal(unitKey) {
  return `PPP-T${unitKey}`
}

/**
 * The seats desks can issue as tickets:
 *   • every lettered seat whose category issues tickets — a tribune desk
 *     ticket for press / NRH / DIG ("MT-D019-A"). A lettered seat put in the
 *     Photo category is not issued: desk seats are not photographers' seats.
 *   • every desk-less seat in the Photo category, while that category issues
 *     tickets — a photographer's seat on the tribune ("PPP-TF001").
 * Other desk-less seats (tribune seats, seats not in use) are never issued.
 * @returns {Set<string>} local seat codes
 */
export function issuableLocals(layout, categories = resolveCategories(), overrides = {}) {
  const on = new Set(categories.filter((c) => c.issuable).map((c) => c.id))
  const out = new Set()
  if (!layout) return out
  for (const desk of layout.desks) {
    for (const seat of desk.seats) {
      const cat = deskSeatCategory(desk, seat, overrides)
      if (cat !== PHOTO_CATEGORY && on.has(cat)) out.add(seat.local)
    }
  }
  if (on.has(PHOTO_CATEGORY)) {
    for (const seat of layout.seats) if (looseSeatCategory(seat, overrides) === PHOTO_CATEGORY) out.add(tribunePhotoLocal(seat.key))
  }
  return out
}

/** Every lettered seat on the map, as local seat codes. */
export function layoutLocals(layout) {
  const out = new Set()
  if (layout) for (const desk of layout.desks) for (const seat of desk.seats) out.add(seat.local)
  return out
}

/**
 * Seat counts per category after overrides.
 * @returns {{ [categoryId]: number, blocked: number, total: number, deskSeats: number }}
 */
export function layoutCounts(layout, overrides = {}) {
  const out = { blocked: 0, total: 0, deskSeats: 0 }
  for (const id of CATEGORY_IDS) out[id] = 0
  if (!layout) return out
  const add = (cat) => { out[cat] = (out[cat] || 0) + 1; out.total++ }
  for (const desk of layout.desks) for (const seat of desk.seats) { add(deskSeatCategory(desk, seat, overrides)); out.deskSeats++ }
  for (const seat of layout.seats) add(looseSeatCategory(seat, overrides))
  return out
}

/**
 * Applies a re-categorisation to a stadium's overrides and returns the new map
 * plus what changed (for the audit trail). Setting a unit back to what the
 * layout draws removes its override; re-categorising a desk clears the
 * overrides of its own seats, so the whole desk follows.
 * @param keys unit keys the admin selected
 * @returns {{ overrides: Object, changes: Array<{ key, from, to }> }}
 */
export function applyCategory(layout, overrides = {}, keys = [], category) {
  const next = { ...cleanOverrides(overrides) }
  const changes = []
  if (!layout || !isCategoryId(category)) return { overrides: next, changes }
  const deskByKey = new Map(layout.desks.map((d) => [d.key, d]))
  const looseByKey = new Map(layout.seats.map((s) => [s.key, s]))
  const set = (key, base, from) => {
    if (from !== category) changes.push({ key, from, to: category })
    if (category === base) delete next[key]
    else next[key] = category
  }
  for (const key of keys) {
    const p = parseUnitKey(key)
    if (!p) continue
    if (p.kind === 'desk') {
      const desk = deskByKey.get(key)
      if (!desk) continue
      const before = { ...next }
      for (const seat of desk.seats) delete next[seat.key]
      const from = deskCategory(desk, before)
      const seatsMoved = desk.seats.some((s) => deskSeatCategory(desk, s, before) !== category)
      if (from !== category || seatsMoved) changes.push({ key, from, to: category })
      if (category === desk.cat) delete next[key]
      else next[key] = category
    } else if (p.kind === 'deskSeat') {
      const desk = deskByKey.get(deskKey(p.desk))
      const seat = desk?.seats.find((s) => s.key === key)
      if (!seat) continue
      set(key, deskCategory(desk, next), deskSeatCategory(desk, seat, next))
    } else {
      const seat = looseByKey.get(key)
      if (!seat) continue
      set(key, seat.cat, looseSeatCategory(seat, next))
    }
  }
  return { overrides: next, changes }
}
