// MIRROR — copied unchanged from the MEO Desk Portal / Central Dashboard (see
// src/meo-seatmaps/README.md). Copy changes from there; do not edit here.
// MT & PPP reservations — the switches, the volunteer cutoff, and the request
// queue (late desk requests + media QR requests) managers review.
//
// Import-free so it runs under plain Node (firestore.rules mirrors the time
// maths in resOn / kickoffAt / ticketMatchOk).
//
// Firestore:
//   appSettings/theme.ticketReservations   global switches (admin, Admin Panel)
//                                          { MT, PPP, qr: bool, cutoffHours: int }
//   appSettings/public.ticketReservations  public mirror of the above (QR page)
//   ticketMatches/{id}.reservations        per-match override (admin/manager); a key
//                                          that is absent inherits the global value
//   ticketRequests/{acr}__{matchId}        one request per client per match
//                                          (a client holds one ticket per match)
//
// Operating model (user decisions, 2026-11-24, revised 2026-11-26 and
// 2026-12-07):
//   • Two phases per match:
//       1. Requests — while a zone's reservations are on, from `cutoffHours`
//          (48) before kick-off until kick-off (the field keeps its old name:
//          it is now when requests OPEN, not when they close). Media
//          request from the QR page, desk volunteers register them at the
//          Media Desk. A request NEVER holds a
//          seat: the seat stays available, and several requests may name the
//          same preferred seat. Admins/managers filter the queue and approve
//          (assign a seat → Awaiting collection) or decline.
//       2. First come, first served — the desk issuing window (MMC from MD-1,
//          stadium desks on matchday): the desk hands the printed ticket over
//          on the spot (Collected) and hands over approved reservations.
//   • Volunteers never reserve a seat directly; admins and managers reserve
//     and hand over at any time (they are the approvers).
//   • The media member is told by a mail draft the manager sends.

export const RES_ZONES = ['MT', 'PPP']
export const DEFAULT_CUTOFF_HOURS = 48
export const DEFAULT_RESERVATIONS = { MT: false, PPP: false, qr: false, cutoffHours: DEFAULT_CUTOFF_HOURS }
export const RES_KEYS = ['MT', 'PPP', 'qr']
export const RES_LABELS = { MT: 'MT requests', PPP: 'PPP requests', qr: 'QR request page' }

export const TICKET_REQUESTS = 'ticketRequests'
export const REQUEST_STATUS = { PENDING: 'Pending', WAITLISTED: 'Waitlisted', APPROVED: 'Approved', DECLINED: 'Declined' }
export const REQUEST_STATUSES = Object.values(REQUEST_STATUS)
export const REQUEST_SOURCES = { QR: 'qr', DESK: 'desk' }
export const SOURCE_LABELS = { qr: 'Self-service (QR)', desk: 'Media Desk', hub: 'Media Hub' }
export const DECLINE_REASONS = ['Capacity full', 'Category restricted', 'Duplicate allocation']
export const NOTES_MAX = 500

// The Central Dashboard's appointed approvers decide requests server-side and
// stamp who/where: reviewedVia 'dashboard', reviewedOrg (e.g. 'AFC'), and on a
// decline an optional staff-only internalNote. The desk only reads them —
// MT/PPP requests are decided in the Central Dashboard alone.
export const viaDashboard = (doc) => doc?.reviewedVia === 'dashboard' || doc?.issuedVia === 'dashboard'

/** "Approved by a@x (AFC) via Central Dashboard" — staff screens only, never client-facing. */
export function reviewerLine(r) {
  if (!r?.reviewedBy || ![REQUEST_STATUS.APPROVED, REQUEST_STATUS.DECLINED, REQUEST_STATUS.WAITLISTED].includes(r.status)) return ''
  const verb = r.status === REQUEST_STATUS.WAITLISTED ? 'Waitlisted' : r.status
  const org = viaDashboard(r) && r.reviewedOrg ? ` (${r.reviewedOrg})` : ''
  return `${verb} by ${r.reviewedBy}${org}${viaDashboard(r) ? ' via Central Dashboard' : ''}`
}

const HOUR_MS = 60 * 60 * 1000
const clampHours = (v, fallback) => {
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= 240 ? n : fallback
}

/** The global switches with gaps filled. */
export function resolveReservations(stored) {
  const s = stored && typeof stored === 'object' ? stored : {}
  return {
    MT: s.MT === true,
    PPP: s.PPP === true,
    qr: s.qr === true,
    cutoffHours: clampHours(s.cutoffHours, DEFAULT_CUTOFF_HOURS),
  }
}

/** A match's override as stored: only the keys an admin/manager set. */
export function cleanMatchOverride(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const k of RES_KEYS) if (typeof r[k] === 'boolean') out[k] = r[k]
  const h = clampHours(r.cutoffHours, null)
  if (h != null) out.cutoffHours = h
  return out
}

/** What applies to this match: the override where set, else the global value. */
export function matchReservations(match, global) {
  const g = resolveReservations(global)
  const o = cleanMatchOverride(match?.reservations)
  return {
    MT: 'MT' in o ? o.MT : g.MT,
    PPP: 'PPP' in o ? o.PPP : g.PPP,
    qr: 'qr' in o ? o.qr : g.qr,
    cutoffHours: o.cutoffHours ?? g.cutoffHours,
    overridden: Object.keys(o),
  }
}

const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))

/**
 * Kick-off instant (ms) in venue time (+03:00). A match without a kick-off
 * time counts from the start of matchday — the cutoff then comes earlier,
 * never later (firestore.rules kickoffAt does the same).
 */
export function kickoffMs(match) {
  if (!isIsoDate(match?.date)) return NaN
  const t = /^(\d{1,2}):(\d{2})$/.exec(String(match?.kickoffTime || '').trim())
  const hh = t ? String(Math.min(23, Number(t[1]))).padStart(2, '0') : '00'
  const mm = t ? t[2] : '00'
  return new Date(`${match.date}T${hh}:${mm}:00+03:00`).getTime()
}

/**
 * When requests are taken for this match: from `cutoffHours` (48) before
 * kick-off until kick-off — half-open [opensAt, closesAt), in ms.
 */
export function requestWindow(match, cfg) {
  const k = kickoffMs(match)
  if (!Number.isFinite(k)) return { opensAt: NaN, closesAt: NaN }
  return { opensAt: k - (cfg?.cutoffHours || DEFAULT_CUTOFF_HOURS) * HOUR_MS, closesAt: k }
}

const msOf = (now) => (typeof now === 'number' ? now : new Date(now).getTime())

/** Requests for this zone are being taken now: switch on, inside the request window. */
export function requestsOpen(match, zone, cfg, now = Date.now()) {
  if (!match || !cfg?.[zone]) return false
  const w = requestWindow(match, cfg)
  const t = msOf(now)
  return Number.isFinite(w.opensAt) && t >= w.opensAt && t < w.closesAt
}

/**
 * How "Reserve" behaves for this desk, match and zone:
 *   'instant' — books the seat now (Awaiting collection): admins and managers
 *   'request' — files a request for the approvers; the seat stays available
 *   'off'     — no requests now; hand over on the spot in the issuing window
 */
export function reserveMode(match, zone, cfg, { override = false, now = Date.now() } = {}) {
  if (!match) return 'off'
  if (override) return 'instant'
  return requestsOpen(match, zone, cfg, now) ? 'request' : 'off'
}

/** Media may file a QR request for this match and zone right now. */
export function qrRequestOpen(match, zone, cfg, now = Date.now()) {
  return !!cfg?.qr && requestsOpen(match, zone, cfg, now)
}

/**
 * Where a match stands, for the desk's status strip:
 *   requests  { open, any, opensAt, closesAt } — any = a zone's reservations are on
 *   issuing   { state, opensAt, closesAt } from tickets.windowState (passed in)
 *   kickoff   ms
 *   phase     'requests' | 'between' | 'issuing' | 'closed'
 */
export function matchPhase(match, cfg, issuing, now = Date.now()) {
  const t = msOf(now)
  const any = !!(cfg?.MT || cfg?.PPP)
  const { opensAt, closesAt } = requestWindow(match, cfg)
  const open = any && Number.isFinite(opensAt) && t >= opensAt && t < closesAt
  const ko = kickoffMs(match)
  let phase = 'between'
  if (issuing?.state === 'open') phase = 'issuing'
  else if (issuing?.state === 'closed') phase = 'closed'
  else if (open) phase = 'requests'
  return { requests: { open, any, opensAt, closesAt }, kickoff: ko, phase }
}

// ---- requests ------------------------------------------------------------------

export function ticketRequestId(clientId, matchId) {
  return `${String(clientId || '').trim()}__${String(matchId || '').trim()}`
}

const text = (v, max) => String(v ?? '').trim().slice(0, max)

/** The doc a media member files from the QR page (fields the rules allow). */
export function newQrTicketRequest({ clientId, email, matchId, zone, notes = '', lang = 'en' }) {
  return {
    clientId: text(clientId, 60),
    matchId: text(matchId, 80),
    zone,
    source: REQUEST_SOURCES.QR,
    status: REQUEST_STATUS.PENDING,
    email: text(email, 200),
    notes: text(notes, NOTES_MAX),
    lang: text(lang, 5) || 'en',
    createdAt: new Date().toISOString(),
  }
}

/** The doc a desk volunteer files for a media client (preferred seat optional). */
export function newDeskTicketRequest({ client, matchId, zone, seatCode = '', notes = '', venueName = '', by = {} }) {
  return {
    clientId: text(client?.id, 60),
    matchId: text(matchId, 80),
    zone,
    source: REQUEST_SOURCES.DESK,
    status: REQUEST_STATUS.PENDING,
    clientName: text(client?.name, 200),
    clientRole: client?.role || '',
    agencyName: text(client?.agencyName, 200),
    seatCode: text(seatCode, 40),
    venueName: text(venueName, 120),
    notes: text(notes, NOTES_MAX),
    filedBy: text(by.email, 200),
    filedByUid: by.uid || '',
    createdAt: new Date().toISOString(),
  }
}

/** Still waiting on a decision. */
export function isOpenRequest(r) {
  return r?.status === REQUEST_STATUS.PENDING || r?.status === REQUEST_STATUS.WAITLISTED
}

/**
 * Open requests per preferred seat for one match: seat code → requests. A
 * seat may be wanted by several media members; none of them holds it.
 */
export function openRequestsBySeat(requests = [], matchId) {
  const out = new Map()
  for (const r of requests) {
    if (r.matchId !== matchId || !r.seatCode || !isOpenRequest(r)) continue
    if (!out.has(r.seatCode)) out.set(r.seatCode, [])
    out.get(r.seatCode).push(r)
  }
  return out
}

/** The zone a client's category requests in: photographers the pitch, the rest the tribune. */
export function zoneForRole(role) {
  return role === 'PHO' ? 'PPP' : 'MT'
}

// ---- outlet tags & ranking -------------------------------------------------------

const nameKey = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')

/** An outlet's tags as stored on vappOutlets (country code, local, big agency). */
export function outletTags(outlet) {
  return {
    country: String(outlet?.country || '').trim().toUpperCase().slice(0, 12),
    local: outlet?.localMedia === true,
    bigAgency: outlet?.bigAgency === true,
  }
}

/** Outlet tags for a client, found by the client's outlet name. */
export function clientTags(client, outlets = []) {
  const key = nameKey(client?.agencyName)
  const outlet = key ? outlets.find((o) => nameKey(o.name) === key) : null
  return { outletId: outlet?.id || '', ...outletTags(outlet) }
}

/** 'A' / 'B' when the outlet's country is one of the match's teams. */
export function teamSide(country, match) {
  const c = String(country || '').trim().toUpperCase()
  const teams = (match?.teams || []).map((t) => String(t || '').trim().toUpperCase())
  if (!c) return ''
  if (teams[0] && teams[0] === c) return 'A'
  if (teams[1] && teams[1] === c) return 'B'
  return ''
}

/** Missed matches: reserved, never collected, and matchday is over. */
export function missedMatches(attendance) {
  if (!attendance) return 0
  return Math.max(0, attendance.matchesRequested - attendance.matchesAttended - attendance.matchesAwaiting)
}

export const CATEGORY_FILTERS = { PHO: 'Photo (PHO)', NRH: 'NRH', REST: 'Rest of media' }
export const TAG_FILTERS = { teamA: 'Team A media', teamB: 'Team B media', local: 'Local media', bigAgency: 'Big agencies' }

/**
 * Rows → the ones every active filter accepts. Filters inside a group are
 * alternatives (PHO or NRH); groups combine (Team A and Local).
 *   filters = { status: Set, tags: Set<teamA|teamB|local|bigAgency>, cats: Set<PHO|NRH|REST>, sources: Set<qr|desk|hub>, q }
 * Row = { request, client, tags: { team, local, bigAgency }, rating, missed }
 */
export function filterRequestRows(rows, filters = {}) {
  const has = (s) => s && s.size > 0
  const q = String(filters.q || '').trim().toLowerCase()
  return rows.filter((r) => {
    if (has(filters.status) && !filters.status.has(r.request.status)) return false
    if (has(filters.sources) && !filters.sources.has(r.request.source)) return false
    if (has(filters.cats)) {
      const role = r.client?.role || r.request.clientRole || ''
      const cat = role === 'PHO' || role === 'NRH' ? role : 'REST'
      if (!filters.cats.has(cat)) return false
    }
    if (has(filters.tags)) {
      const t = r.tags || {}
      const ok = (filters.tags.has('teamA') && t.team === 'A') || (filters.tags.has('teamB') && t.team === 'B')
        || (filters.tags.has('local') && t.local) || (filters.tags.has('bigAgency') && t.bigAgency)
      if (!ok) return false
    }
    if (q) {
      const hay = [r.request.clientId, r.client?.name, r.request.clientName, r.client?.agencyName, r.request.agencyName]
        .filter(Boolean).join(' ').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/** Rating high → low, then fewer missed matches, then first come first served. */
export function sortByRating(rows) {
  return [...rows].sort((a, b) => (b.rating - a.rating)
    || (a.missed - b.missed)
    || String(a.request.createdAt || '').localeCompare(String(b.request.createdAt || '')))
}

export function sortByTime(rows) {
  return [...rows].sort((a, b) => String(a.request.createdAt || '').localeCompare(String(b.request.createdAt || '')))
}

/** mailto: telling the media member their seat (the manager presses Send). */
export function approvalMailto({ email, name, matchText, seatText, detail, eventName = '' }) {
  const subject = `${eventName ? `${eventName} — ` : ''}Your media seat for ${matchText}`
  const body = [
    `Dear ${name || 'colleague'},`,
    '',
    `Your request is approved. Your seat for ${matchText}:`,
    '',
    `  ${seatText}${detail ? ` — ${detail}` : ''}`,
    '',
    'Collect the printed ticket at the Media Welcome Desk with your accreditation. A seat nobody collects is released.',
    '',
    'Media Operations',
  ].join('\n')
  return `mailto:${encodeURIComponent(email || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
}

export function declineMailto({ email, name, matchText, reason, eventName = '' }) {
  const subject = `${eventName ? `${eventName} — ` : ''}Your media seat request for ${matchText}`
  const body = [
    `Dear ${name || 'colleague'},`,
    '',
    `We could not allocate a seat for ${matchText}${reason ? ` (${reason.toLowerCase()})` : ''}.`,
    'Please visit the Media Welcome Desk if you have any questions.',
    '',
    'Media Operations',
  ].join('\n')
  return `mailto:${encodeURIComponent(email || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
}
