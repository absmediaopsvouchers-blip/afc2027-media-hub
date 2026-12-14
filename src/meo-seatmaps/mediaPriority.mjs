// MIRROR — copied unchanged from the MEO Desk Portal / Central Dashboard (see
// src/meo-seatmaps/README.md). Copy changes from there; do not edit here.
// AC27 Media Ticketing — priority tiers (P1 highest … P4 lowest).
//
// Spec: Media Hub/ac27_media_ticketing_priority_specification.md. A request is
// bucketed by the applicant's Member Association (MA) — read from their
// agency's "Country / MA" in the VAPP outlet register — and the match:
//
//   Group stage    P1 the two competing MAs
//                  P2 the host MA, or another MA of the same group
//                  P3 any other MA playing in the tournament
//                  P4 everyone else (international / non-competing)
//   Knockout       P1 the two competing MAs
//                  P2 the host MA, or the confirmed next-round opponent
//                  P3 / P4 as above
//
// Kept stateless on purpose (spec §6): the same function can sort raw requests
// before AFC approves quotas, or sort the approved list before notifications.

export const DEFAULT_HOST_MA = 'KSA'
export const STAGE = { GROUP: 'GROUP', KNOCKOUT: 'KNOCKOUT' }
export const GROUP_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F']

export const PRIORITY_LABELS = {
  1: 'Competing MA',
  2: 'Host / group MA',
  3: 'Tournament MA',
  4: 'Other media',
}
export const PRIORITY_LABELS_KO = { ...PRIORITY_LABELS, 2: 'Host / next opponent' }

// AFC Member Associations (FIFA trigrams) — the codes the outlet register and
// the match list use. Names let a typed "Saudi Arabia" resolve to KSA.
export const AFC_MAS = {
  AFG: 'Afghanistan', AUS: 'Australia', BAN: 'Bangladesh', BHR: 'Bahrain', BHU: 'Bhutan', BRU: 'Brunei',
  CAM: 'Cambodia', CHN: 'China', GUM: 'Guam', HKG: 'Hong Kong', IDN: 'Indonesia', IND: 'India', IRN: 'Iran',
  IRQ: 'Iraq', JOR: 'Jordan', JPN: 'Japan', KGZ: 'Kyrgyzstan', KOR: 'Korea Republic', KSA: 'Saudi Arabia',
  KUW: 'Kuwait', LAO: 'Laos', LBN: 'Lebanon', MAC: 'Macau', MAS: 'Malaysia', MDV: 'Maldives', MNG: 'Mongolia',
  MYA: 'Myanmar', NEP: 'Nepal', NMI: 'Northern Mariana Islands', OMA: 'Oman', PAK: 'Pakistan', PHI: 'Philippines',
  PLE: 'Palestine', PRK: 'Korea DPR', QAT: 'Qatar', SIN: 'Singapore', SRI: 'Sri Lanka', SYR: 'Syria',
  THA: 'Thailand', TJK: 'Tajikistan', TKM: 'Turkmenistan', TLS: 'Timor-Leste', TPE: 'Chinese Taipei',
  UAE: 'United Arab Emirates', UZB: 'Uzbekistan', VIE: 'Vietnam', YEM: 'Yemen',
}

const ALIASES = {
  'saudi': 'KSA', 'ksa': 'KSA', 'sau': 'KSA', 'kingdom of saudi arabia': 'KSA',
  'south korea': 'KOR', 'korea': 'KOR', 'republic of korea': 'KOR', 'north korea': 'PRK', 'dpr korea': 'PRK',
  'uae': 'UAE', 'emirates': 'UAE', 'are': 'UAE', 'iran, islamic republic of': 'IRN', 'ir iran': 'IRN',
  'taiwan': 'TPE', 'viet nam': 'VIE', 'state of palestine': 'PLE', 'kyrgyz republic': 'KGZ',
  'east timor': 'TLS', 'brunei darussalam': 'BRU', 'hong kong, china': 'HKG', 'macau, china': 'MAC',
}
const BY_NAME = Object.fromEntries(Object.entries(AFC_MAS).map(([code, name]) => [name.toLowerCase(), code]))

/**
 * Free text → an MA code. Accepts a code ("ksa"), an AFC country name
 * ("Saudi Arabia") or a common alias. Anything else is kept as typed (upper
 * case, ≤ 12 chars) so a non-AFC country (e.g. "ENG") still reads as P4.
 */
export function normalizeMa(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const low = raw.toLowerCase().replace(/\s+/g, ' ')
  const up = raw.toUpperCase()
  if (AFC_MAS[up]) return up
  return BY_NAME[low] || ALIASES[low] || up.slice(0, 12)
}

export function maName(code) {
  return AFC_MAS[code] || ''
}

const codes = (list) => [...new Set((list || []).map(normalizeMa).filter(Boolean))]

/** appSettings/theme.ticketPriority → { hostMa, groups: { A: [...] }, extraMas, tournamentMas: Set }. */
export function priorityConfig(settings) {
  const raw = settings?.ticketPriority || {}
  const groups = {}
  for (const [g, list] of Object.entries(raw.groups || {})) {
    const letter = String(g).trim().toUpperCase()
    const mas = codes(list)
    if (letter && mas.length) groups[letter] = mas
  }
  const hostMa = normalizeMa(raw.hostMa) || DEFAULT_HOST_MA
  const extraMas = codes(raw.extraMas)
  const tournamentMas = new Set([hostMa, ...Object.values(groups).flat(), ...extraMas])
  return { hostMa, groups, extraMas, tournamentMas }
}

/** Cleans an admin draft into what is stored on appSettings/theme.ticketPriority. */
export function cleanPriorityConfig(draft) {
  const cfg = priorityConfig({ ticketPriority: draft })
  return { hostMa: cfg.hostMa, groups: cfg.groups, extraMas: cfg.extraMas }
}

/** The group both teams sit in, or ''. */
export function groupOfTeams(teams, cfg) {
  const [a, b] = (teams || []).map(normalizeMa)
  if (!a || !b) return ''
  for (const [g, mas] of Object.entries(cfg.groups)) if (mas.includes(a) && mas.includes(b)) return g
  return ''
}

/**
 * A ticketMatch → what the tier rules need. Stored `stage` / `group` /
 * `nextOpponent` on the match win; otherwise a match whose two teams share a
 * configured group is a group match, and one whose teams do not is knockout.
 */
export function matchPriorityContext(match, cfg) {
  const teams = (match?.teams || []).map(normalizeMa).filter(Boolean)
  const derivedGroup = groupOfTeams(teams, cfg)
  const stored = String(match?.stage || '').toUpperCase()
  const stage = stored === STAGE.GROUP || stored === STAGE.KNOCKOUT
    ? stored
    : (derivedGroup || teams.length < 2 || !Object.keys(cfg.groups).length ? STAGE.GROUP : STAGE.KNOCKOUT)
  const group = stage === STAGE.GROUP ? (String(match?.group || '').trim().toUpperCase() || derivedGroup) : ''
  return {
    stage,
    group,
    teams,
    groupMas: group ? cfg.groups[group] || [] : [],
    nextOpponent: stage === STAGE.KNOCKOUT ? normalizeMa(match?.nextOpponent) : '',
    derived: !stored,
  }
}

/**
 * Spec §3 reference implementation. `ctx` is matchPriorityContext(); returns 1–4.
 * An applicant with no known MA is P4.
 */
export function assignPriorityTier(userMa, ctx, cfg) {
  const ma = normalizeMa(userMa)
  if (!ma) return 4
  if (ctx.teams.includes(ma)) return 1
  const p2 = new Set([cfg.hostMa])
  if (ctx.stage === STAGE.GROUP) ctx.groupMas.forEach((m) => p2.add(m))
  else if (ctx.nextOpponent) p2.add(ctx.nextOpponent)
  if (p2.has(ma)) return 2
  if (cfg.tournamentMas.has(ma)) return 3
  return 4
}

/** Convenience: tier for an MA at a match, straight from settings. */
export function tierFor(userMa, match, settings) {
  const cfg = priorityConfig(settings)
  return assignPriorityTier(userMa, matchPriorityContext(match, cfg), cfg)
}

/** The tier's label for this match's stage. */
export function tierLabel(tier, ctx) {
  return (ctx?.stage === STAGE.KNOCKOUT ? PRIORITY_LABELS_KO : PRIORITY_LABELS)[tier] || ''
}

/**
 * What an outlet is in the tournament overall (no match): the outlet list's
 * "privilege profile" line.
 */
export function outletStanding(ma, cfg) {
  const code = normalizeMa(ma)
  if (!code) return { code: '', text: 'No country / MA — P4 at every match', tone: 'none' }
  const groupOf = Object.entries(cfg.groups).find(([, mas]) => mas.includes(code))?.[0] || ''
  if (code === cfg.hostMa) return { code, text: `Host MA${groupOf ? ` · Group ${groupOf}` : ''} — P1 in own matches, P2 elsewhere`, tone: 'host' }
  if (groupOf) return { code, text: `Group ${groupOf} — P1 own matches, P2 group matches, P3 elsewhere`, tone: 'team' }
  if (cfg.tournamentMas.has(code)) return { code, text: 'Tournament MA — P3 (P1 in own matches)', tone: 'team' }
  return { code, text: 'Not in the tournament — P4', tone: 'other' }
}
