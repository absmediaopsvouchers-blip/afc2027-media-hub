// MIRROR — copied unchanged from the MEO Desk Portal / Central Dashboard (see
// src/meo-seatmaps/README.md). Copy changes from there; do not edit here.
//
// The MEO Desk Portal owns these collections (its firestore.rules and
// src/lib/tickets.js + src/lib/ticketReservations.js are the source of truth);
// this file mirrors exactly the parts the Dashboard needs, so a decision made
// here writes the same documents a MEO manager's would:
//
//   ticketRequests/{acr}__{matchId}   the request (status Pending → Approved |
//                                     Declined, or Waitlisted in between)
//   ticketClaims/{matchId}::{seat}    the live ticket (status 'Approved' =
//                                     "Awaiting collection" until a desk hands
//                                     it over and marks it Collected)
//   ticketHistory/{matchId}::{seat}::{ms}   permanent copy of every approval
//   ticketMatches/{id}/seatMaps/{shard}     seats{ local: 'A' | 'B' } (sparse)
//   ticketMatches/{id}.counts               "{zone}::{station}" → issued
//   ticketEvents/{auto}                      audit line per approval
//
// Requests arrive from several places and the logic here must not care which:
// source 'qr' (public request page), 'desk' (a MEO desk volunteer), and next
// the Media Hub where clients sign in (expected source 'hub'). A request may
// carry no name/category at all (QR), so the holder always comes from
// clients/{clientId}.
//
// Import-free: the Dashboard server runs it inside the transaction and the
// browser uses it to pre-check and to label things.

export const TICKET_REQUESTS = 'ticketRequests'
export const TICKET_CLAIMS = 'ticketClaims'
export const TICKET_HISTORY = 'ticketHistory'
export const TICKET_EVENTS = 'ticketEvents'

export const REQUEST_STATUS = { PENDING: 'Pending', WAITLISTED: 'Waitlisted', APPROVED: 'Approved', DECLINED: 'Declined' }
export const REQUEST_STATUSES = Object.values(REQUEST_STATUS)
export const OPEN_REQUEST_STATUSES = [REQUEST_STATUS.PENDING, REQUEST_STATUS.WAITLISTED]
export const isOpenRequest = (r) => OPEN_REQUEST_STATUSES.includes(r?.status)

// The MEO rules accept exactly these on a decline (clients may see them once
// the Media Hub shows request status, so they stay short and neutral). Extra
// context goes in the staff-only `internalNote`.
export const DECLINE_REASONS = ['Capacity full', 'Category restricted', 'Duplicate allocation']
export const INTERNAL_NOTE_MAX = 500

export const SOURCE_LABELS = { qr: 'Self-service (QR)', desk: 'Media Desk', hub: 'Media Hub' }
export const sourceLabel = (s) => SOURCE_LABELS[s] || (s ? String(s) : '—')

// Ticket (claim) statuses.
export const TICKET_STATUS = { APPROVED: 'Approved', COLLECTED: 'Collected', RELEASED: 'Released' }

export const ZONES = ['MT', 'PPP']
export const ZONE_LABELS = { MT: 'Media Tribune', PPP: 'Pitch Photo Positions' }
// Photographers on the photo positions; desks in the tribune for the rest.
export const ZONE_HOLDER_ROLES = { MT: ['PRE', 'NRH', 'DIG'], PPP: ['PHO'] }
export const isZoneHolderRole = (zone, role) => (ZONE_HOLDER_ROLES[zone] || []).includes(role)
export const zoneForRole = (role) => (role === 'PHO' ? 'PPP' : ZONE_HOLDER_ROLES.MT.includes(role) ? 'MT' : '')

export const STATIONS = { MMC: 'MMC', VENUE: 'VENUE' }
export const PHASES = { MD1: 'MD-1', MD: 'MD' }

const MT_LETTERS = ['A', 'B', 'C']
const MT_DESKS_PER_SHARD = 25
const PPP_POSITIONS_PER_SHARD = 30
export const SEAT_ASSIGNED = 'A'
export const SEAT_BLOCKED = 'B'

const pad = (n, width) => String(n).padStart(width, '0')

export const ticketRequestId = (clientId, matchId) => `${String(clientId || '').trim()}__${String(matchId || '').trim()}`
export const claimDocId = (matchId, seatCode) => `${matchId}::${seatCode}`
export function historyDocId(matchId, seatCode, issuedAt) {
  const ms = new Date(issuedAt).getTime()
  return `${matchId}::${seatCode}::${Number.isFinite(ms) ? ms : 0}`
}
export const countsKey = (zone, station) => `${zone}::${station}`
export const pppSeatCode = (venueCode, position) => `${venueCode}-PPP-P${pad(position, 3)}`

/** "KAS-MT-D012-A" | "KAS-PPP-P045" | "KAS-PPP-TF001" → parts, or null. */
export function parseSeatCode(code) {
  const s = String(code || '').trim().toUpperCase()
  let m = s.match(/^(?:([A-Z0-9]+)-)?MT-D(\d{3})-([A-Z])$/)
  if (m) return { venueCode: m[1] || '', zone: 'MT', desk: Number(m[2]), letter: m[3], position: null, local: `MT-D${m[2]}-${m[3]}` }
  m = s.match(/^(?:([A-Z0-9]+)-)?PPP-P(\d{3})$/)
  if (m) return { venueCode: m[1] || '', zone: 'PPP', desk: null, letter: null, position: Number(m[2]), local: `PPP-P${m[2]}` }
  m = s.match(/^(?:([A-Z0-9]+)-)?PPP-T([A-Z]\d{3})$/)
  if (m) return { venueCode: m[1] || '', zone: 'PPP', desk: null, letter: null, position: null, unit: m[2], local: `PPP-T${m[2]}` }
  return null
}

export function shardForLocal(local) {
  const p = parseSeatCode(local)
  if (!p) return ''
  if (p.unit) return 'PPP-01' // tribune photo positions share the first PPP shard
  return p.zone === 'MT'
    ? `MT-${pad(Math.ceil(p.desk / MT_DESKS_PER_SHARD), 2)}`
    : `PPP-${pad(Math.ceil(p.position / PPP_POSITIONS_PER_SHARD), 2)}`
}

/** Desks / pitch positions a match has, from its stored capacity. */
export function matchInventory(match) {
  const cap = match?.capacity || {}
  return { mtDesks: Math.floor((Number(cap.MT) || 0) / MT_LETTERS.length), pppPositions: Number(cap.PPP) || 0 }
}

/**
 * The free seats of one zone, in seat order: every desk/position the match's
 * inventory holds, minus the ones its seat map marks taken or blocked.
 * @param issuable Set of local codes the stadium map lets the desks issue
 *   (shared/seatMaps issuableLocals), or null for a stadium without a map.
 *   With it, tribune seats are only the issuable desk seats (no TV desks, no
 *   seat letters a desk does not have) and the PPP list gains the
 *   photographers' tribune seats (PPP-T…).
 */
export function freeSeats(match, seatMap = {}, zone, issuable = null) {
  const inv = matchInventory(match)
  const code = match?.venueCode || ''
  const out = []
  if (zone === 'MT') {
    for (let d = 1; d <= inv.mtDesks; d++) {
      for (const l of MT_LETTERS) {
        const local = `MT-D${pad(d, 3)}-${l}`
        if (issuable && !issuable.has(local)) continue
        if (!seatMap[local]) out.push(`${code}-${local}`)
      }
    }
  } else if (zone === 'PPP') {
    for (let p = 1; p <= inv.pppPositions; p++) {
      const local = `PPP-P${pad(p, 3)}`
      if (!seatMap[local]) out.push(`${code}-${local}`)
    }
    if (issuable) {
      for (const local of [...issuable].filter((l) => l.startsWith('PPP-T')).sort()) {
        if (!seatMap[local]) out.push(`${code}-${local}`)
      }
    }
  }
  return out
}

// The pitch's groups of photo positions: the stadium's own (ticketVenues
// pppSegments, edited in MEO) or the printed map's six even groups — as the
// MEO portal's inventoryOf() / defaultPppSegments() resolve them.
const PPP_SIDES = ['left-lower', 'left-upper', 'top-left', 'top-right', 'right-upper', 'right-lower']
export function pitchSegmentsFor(venueDoc, positions) {
  if (Array.isArray(venueDoc?.pppSegments) && venueDoc.pppSegments.length) return venueDoc.pppSegments
  const n = Math.max(0, Math.floor(Number(positions) || 0))
  const size = Math.floor(n / PPP_SIDES.length)
  const out = []
  let from = 1
  PPP_SIDES.forEach((side, i) => {
    const count = i === PPP_SIDES.length - 1 ? n - size * (PPP_SIDES.length - 1) : size
    if (count <= 0) return
    out.push({ side, from, to: from + count - 1 })
    from += count
  })
  return out
}

/**
 * Whether the desks may issue a seat at all, by the stadium map. Pitch
 * positions are not on the tribune map (their count is the inventory); a
 * stadium without a map (issuable null) allows everything in its inventory.
 */
export function seatIssuable(local, issuable) {
  if (!issuable || String(local).startsWith('PPP-P')) return true
  return issuable.has(local)
}

export function toMillis(v) {
  if (v == null) return NaN
  if (typeof v.toMillis === 'function') return v.toMillis()
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'number') return v
  if (typeof v === 'object' && 'seconds' in v) return v.seconds * 1000 + Math.floor((v.nanoseconds || v._nanoseconds || 0) / 1e6)
  if (typeof v === 'object' && '_seconds' in v) return v._seconds * 1000
  return new Date(v).getTime()
}

function windowOpen(w, now) {
  const a = toMillis(w?.opensAt)
  const b = toMillis(w?.closesAt)
  return Number.isFinite(a) && Number.isFinite(b) && now >= a && now < b
}

/**
 * Where a Dashboard approval is counted. The ticket is a reservation
 * ("Awaiting collection"): the volunteers at the stadium (SMC) or MMC desk hand
 * it over and mark it collected — either desk may (MEO rules check the venue,
 * not the station). For the MMC-vs-stadium split it counts as a stadium
 * ticket on matchday and an MMC ticket before.
 */
export function approvalStation(match, now = Date.now()) {
  return windowOpen(match?.venueWindow, now) ? STATIONS.VENUE : STATIONS.MMC
}

/** 'MD' | 'MD-1' | 'Reserved' — the phase stamped on the ticket. */
export function approvalPhase(match, now = Date.now()) {
  if (windowOpen(match?.venueWindow, now)) return PHASES.MD
  if (windowOpen(match?.mmcWindow, now)) return PHASES.MD1
  return 'Reserved'
}

export function matchClosedRoles(match) {
  const list = Array.isArray(match?.closedRoles) ? match.closedRoles : []
  return [...ZONE_HOLDER_ROLES.PPP, ...ZONE_HOLDER_ROLES.MT].filter((r) => list.includes(r))
}

export function matchLabel(match) {
  if (!match) return ''
  const teams = (match.teams || []).filter(Boolean).join(' vs ')
  return [match.id, teams].filter(Boolean).join(' · ')
}

/** The holder fields copied onto a ticket (a snapshot; the profile stays the truth). */
export function ticketHolderFields(client) {
  return {
    clientId: client?.id || '',
    clientName: client?.name || '',
    clientRole: client?.role || '',
    agencyName: client?.agencyName || '',
  }
}

/**
 * Checks one approval before anything is written. Pure: the caller hands in
 * what it read (inside its transaction, on the server).
 * @param request  the ticketRequests doc (with id)
 * @param client   clients/{request.clientId} (with id), or null
 * @param match    ticketMatches/{request.matchId} (with id), or null
 * @param seatCode the seat to assign
 * @param seatValue the seat map's value for it ('' / undefined = free)
 * @param heldInZone a live ticket this client already holds in the zone, or null
 * @param closedRolesApply false for admins (they may correct a closed category)
 * @returns {string} '' when the approval may go ahead, else why not
 */
export function approvalProblem({ request, client, match, seatCode, seatValue, heldInZone = null, closedRolesApply = true, issuable = null }) {
  if (!request) return 'That request no longer exists.'
  if (!isOpenRequest(request)) return `That request is already ${String(request.status || '').toLowerCase()}.`
  if (!match) return 'That match is no longer listed.'
  if (!client) return 'The applicant is no longer in the client register.'
  const seat = parseSeatCode(seatCode)
  if (!seat || !seat.venueCode) return 'Enter a full seat code, e.g. KAS-MT-D012-A.'
  if (seat.venueCode !== match.venueCode) return `${seatCode} is not a seat at ${match.venueCode}.`
  if (seat.zone !== request.zone) return `This is a ${ZONE_LABELS[request.zone] || request.zone} request — pick a ${request.zone} seat.`
  const inv = matchInventory(match)
  if (seat.zone === 'MT' && (seat.desk < 1 || seat.desk > inv.mtDesks || !MT_LETTERS.includes(seat.letter))) return `${seatCode} is outside this stadium's tribune.`
  if (seat.zone === 'PPP' && seat.position != null && (seat.position < 1 || seat.position > inv.pppPositions)) return `${seatCode} is outside this stadium's photo positions.`
  // A free seat of a type the desks do not issue (TV desks, a turned-off seat
  // type, a letter that desk does not have). A taken seat falls through to
  // the "taken" message below.
  if (!seatValue && !seatIssuable(seat.local, issuable)) return `${seatCode} is not a seat the media desks issue — pick one from the map.`
  if (!isZoneHolderRole(seat.zone, client.role)) {
    return `${client.name || client.id} (${client.role || 'no category'}) cannot hold a ${ZONE_LABELS[seat.zone]} ticket — ${seat.zone === 'PPP' ? 'photographers (PHO) only' : 'PRE, NRH and DIG only'}.`
  }
  if (closedRolesApply && matchClosedRoles(match).includes(client.role)) return `${client.role} tickets are closed for this match.`
  if (heldInZone) return `${client.name || client.id} already holds ${heldInZone.seatCode} for this match — approve with that seat instead.`
  if (seatValue === SEAT_BLOCKED) return `${seatCode} is blocked.`
  if (seatValue) return `${seatCode} was just taken — pick another seat.`
  return ''
}

/** A decline's inputs, checked. @returns {string} '' when fine */
export function declineProblem({ request, reason, note = '' }) {
  if (!request) return 'That request no longer exists.'
  if (!isOpenRequest(request)) return `That request is already ${String(request.status || '').toLowerCase()}.`
  if (!DECLINE_REASONS.includes(reason)) return 'Choose a reason.'
  if (String(note || '').length > INTERNAL_NOTE_MAX) return `Keep the note under ${INTERNAL_NOTE_MAX} characters.`
  return ''
}

/** Who decided, as stamped on the request (MEO reads reviewedBy). */
export function reviewerFields(caller, at) {
  return {
    reviewedBy: caller?.email || '',
    reviewedByUid: caller?.uid || '',
    reviewedAt: at,
    // Decided from the Central Dashboard, and on whose behalf.
    reviewedVia: 'dashboard',
    reviewedOrg: caller?.organization || (caller?.role === 'admin' ? 'Dashboard admin' : ''),
  }
}
