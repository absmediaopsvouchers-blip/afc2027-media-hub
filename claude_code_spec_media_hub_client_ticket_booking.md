# Claude Code Implementation Spec: Media Hub Client Media Ticket Booking

## 1. Objective & Scope
Update the **Media Hub · AFC Asian Cup Saudi Arabia 2027** client web portal so accredited media representatives can log in on mobile devices (portrait-first `375px–430px`) and book match-day media tickets.

**Core Scope Rules:**
1. **Focus Exclusively on Media Ticket Booking:** Do **not** include stadium VAPP / vehicle parking requests in this update.
2. **Strict Client Privacy Isolation:** Clients must **never** see operational desk telemetry (`246 left of 272`, `20 blocked`, `Awaiting collection` vs `Collected`, or other journalists' names, outlets, or accreditation numbers).
3. **Role-Based Booking Access (`PRE` vs `PHO`):**
   * **Written Press (`PRE` / `NRH`):** Can browse open matches and request standard **Media Tribune** desk seats (`D{Desk}-{A|B|C}`). Dedicated TV/commentary desks and Photo desks are automatically marked unavailable.
   * **Photographers (`PHO`):** Can browse open matches and switch between **Pitch Photo Positions** (`P01–P40+`) and **Media Tribune Photo Seats** (when open for the selected fixture). If Tribune Photo Seats are full/unavailable for a specific match, display a clear match-level notice while keeping Pitch Photo Positions bookable.

---

## 2. Visual Identity & Design System (Matching Media Hub)
* **Primary Brand Navy:** `#141D63` (top header bar, active badges, `Your Seat` state, QR card headers).
* **Secondary Metallic Gold:** `#D8BD6B` → `#C4A24C` gradient (`Sign in`, `Media Ticket Booking`, `Select Seat →`, `Request Ticket`, `Show Ticket QR`).
* **Canvas Background:** `#F2F3F7` light cool grey with `#FFFFFF` cards (`rounded-[16px]`, `1px solid #E2E8F0`).
* **Typography:**
  * Condensed display headings (`Anton` / `Oswald` uppercase/bold) for `Media Hub`, `Sign in to My Hub`, and `Select a Match`.
  * Clean sans-serif (`Inter`) for body copy, match cards, seat labels, and metadata.
* **Bottom Navigation Bar (5 Tabs):**
  * `News` | `PCR Info` | `Shuttles` | `My Hub` (active gold underline `#C4A24C`) | `Tournament Info`.

---

## 3. End-to-End Client User Flow

### Step 1: Sign In to My Hub (`Sign in to My Hub`)
* **Inputs (`min-height: 44px`, `16px` mobile font-size to prevent iOS auto-zoom):**
  * `Accredited email address`
  * `Accreditation number` (e.g., `PRE-0412` or `PHO-0189`)
* **Primary CTA:** Full-width metallic gold `Sign in` button.
* **Helper Footer:** *"Both must match your accreditation record. If they don’t, the Media Welcome desk at the MMC or the stadium can help."*

### Step 2: My Hub Profile & Personal Tickets (`My Hub` Home)
Once authenticated, display:
1. **Client Accreditation Card:** Shows only the logged-in user's accreditation badge (`PRE` or `PHO`), accreditation ID, full name, media outlet, and a `Sign out` button.
2. **Primary Entry Card (`Media Ticket Booking`):** Prominent metallic gold CTA card launching the match selection screen.
3. **My Booked Match Tickets:** Lists **only** the logged-in user's confirmed match tickets with:
   * Match code & fixture (e.g., `Match 14 · Saudi Arabia vs Japan`)
   * Assigned seat/position code (`D61-B` or `P14`) and location description
   * Venue & kick-off time
   * `Show Ticket QR` button (opens high-contrast digital E-Ticket QR modal with stadium gate info)
   * `Modify / Cancel` button (returns directly to the match seat map to switch or release the seat)

### Step 3: Select an Available Match (`Select a Match`)
* Back navigation button (`← My Hub`) + active role indicator pill (`PRE · Media Tribune` or `PHO · Photo Positions`).
* List of fixture cards showing:
  * Match number, tournament stage, teams, venue (*King Abdullah Sport City*), and date/time.
  * Status pill: `Open` (emerald), `Opens Soon` (muted grey), or `✓ {SeatCode}` if the client already holds a ticket for that match.
  * Role-specific availability indicator:
    * For `PHO`: distinguishes between `Pitch & Tribune Photo Open` vs `Pitch Photo Open · Tribune Photo Full`.
  * Action button: `Select Seat →` or `Change Seat` for open fixtures.

### Step 4: Match Seat / Position Booking (`Map` & `List view`)
1. **Top Match Bar:** `← Matches` back button + fixture title & venue/time.
2. **PHO Zone Switcher (Rendered only when `role === 'PHO'`):**
   * 2-pill toggle: `[ Pitch Photo Positions ]` | `[ Tribune Photo Seats ]` (with `Full` tag and dismissible notice banner if `tribunePhotoOpen === false` for that match).
3. **View Switcher & Strict 3-State Client Legend:**
   * Toggle between `🗺 Map` (interactive pan & pinch-to-zoom stadium layout) and `☰ List view` (1-handed portrait card grid).
   * **Client Legend (Strictly 3 states — no admin patterns):**
     * **Available:** `#F5DF4D` (warm yellow)
     * **Unavailable:** `#E2E5EC` (neutral muted grey, non-interactive)
     * **Your Seat:** `#141D63` (deep navy with `#D8BD6B` gold border and `✓`)
4. **Media Tribune Stadium Map Architecture (Must Match Reference Layout):**
   * Top green `FIELD OF PLAY` strip (`#4E8A3E`).
   * **4 Vertical Bays** separated by vertical stair aisles:
     * **Left Bay:** Desks `62–59`, `70–66`, `77–74`, `84–81`, `91–88`, `100–96`, `108–105` (with `A`, `B`, `C` seat cells below each desk header).
     * **Center-Left Bay:** Tribune Photo Desks `58–57`, standard desks `65–63`, TV/Commentary rows `73–71` & `80–78`, standard desks `87–85`, `95–92`, `104–101`.
     * **Center-Right Bay:** Tribune Photo Desks `06–05`, standard desks `14–12`, TV/Commentary rows `21–19` & `28–26`, standard desks `35–33`, `44–41`, `48–45`.
     * **Right Bay:** Desks `04–01`, `11–07`, `18–15`, `25–22`, `32–29`, `40–36`.
   * **Portrait Ergonomics:** Quick-jump bay chips (`Left Bay`, `Center-Left`, `Center-Right`, `Right Bay`), floating `+` / `−` / `Fit` zoom buttons, and 1-finger pan / 2-finger pinch-to-zoom.
5. **Pitch Photo Positions Map (For `PHO`):**
   * Perimeter layout around the green pitch (`North Goal`, `East Touchline`, `South Goal`, `West Touchline`) with tappable position buttons (`P01–P40+`).
6. **Booking Confirmation Bottom Sheet:**
   * Tapping any `Available` seat/position opens a thumb-reachable bottom sheet displaying the seat/position code, match fixture, the logged-in client's name & accreditation number, a notice if replacing an existing ticket for that match, and a primary metallic gold `Request Ticket` CTA.
   * Tapping `Your Seat` opens a bottom sheet with `Show Ticket QR` and `Cancel Ticket`.

---

## 4. Technical & Security Checklist for Claude Code
- [ ] **API / Data Filtering:** Ensure backend/client selectors never expose other clients' PII or operational desk states (`blocked`, `awaiting_collection`, `collected`) to the client frontend—collapse all non-bookable states into a single boolean `isAvailable` (plus `isCurrentUserSeat`).
- [ ] **Role Enforcement:** Enforce role-based eligibility both in UI rendering and on ticket request submission (`PRE` cannot request `PHO` pitch/tribune positions; `PHO` cannot request standard `PRE` writing desks or closed Tribune Photo sections).
- [ ] **Single-Ticket-Per-Match Rule:** Confirming a new seat for a match atomically replaces any previous seat held by that user for the same match and returns the old seat to the available pool.
- [ ] **Portrait Mobile Responsiveness:** Test at `375×667`, `390×844`, and `428×926` viewports to verify zero horizontal page overflow, `>= 44px` touch targets on controls, and smooth pinch-zoom on the stadium map.