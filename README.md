# Birmingham Underground Television (BUT)

> **Status: Early Pre-Production / Active Development (Proof-of-Concept Preview)**
>
> Birmingham Underground Television (BUT) is currently in early development. **The channel is not yet airing on a regular broadcast schedule and is not yet hosted in full.** This repository hosts a lightweight, static proof-of-concept preview on GitHub Pages so the broadcast interface, standby slate, and traffic tools can be inspected and iterated on in the open. Full media hosting and scheduled linear broadcast operations will move to a dedicated self-hosted/paid server once the initial programming library and licensing commitments are in place.

---

## Vision

**Birmingham Underground Television (BUT)** is a grassroots, local-first indie broadcast channel built for Birmingham, Alabama. Inspired by community-driven public access and independent media models, BUT is designed to showcase:

- Local and regional independent films and shorts
- Birmingham-area music videos and instrumental audio
- Experimental cinema, student films, and regional cultural programming

The long-term plan includes nonprofit alignment, a sustainable filmmaker licensing pipeline, and either a 24/7 or curated block-based (nightly/weekend) linear stream with zero reliance on generic Golden Age public-domain filler.

---

## Live Preview (In-Development POC)

Once published via GitHub Pages, the static prototype components can be viewed directly in the browser:

- **Broadcast Playout Monitor:** `https://blainekyle.github.io/birmingham-underground-tv/`
- **Traffic Scheduler & Timeline Grid:** `https://blainekyle.github.io/birmingham-underground-tv/admin/traffic.html`
- **Filmmaker Ripcord Portal:** `https://blainekyle.github.io/birmingham-underground-tv/ripcord.html`

> *Note: Sample entries currently in `schedule.json`, `catalog.json`, and `standby_audio.json` are temporary development placeholders used to test playout timing, standby fallbacks, and broadcast graphics.*

---

## Current Stage & Editorial Principles

BUT is in **early pre-production** with no formally licensed third-party library yet. The immediate focus is building credibility through structure, polish, and filmmaker-friendly tooling rather than rushing raw volume:

- **Indie & Local Tone First:** Maintain a cohesive underground/local broadcast identity (branded bumpers, standby slate, lower-third credits) rather than falling back on Golden Age public-domain movies.
- **Strict Rights Hygiene:** Every piece of media placed into rotation will have clear, verified redistribution rights—starting with self-owned shorts and individually vetted Creative Commons / public-domain indie works. Unverified user-uploaded Archive.org rips and restricted archival broadcasts (such as APT/PBS programming) will not be used without explicit clearance.
- **Filmmaker-First Outreach:** Early outreach focuses on non-binding **expressions of interest** backed by a working POC, a static schedule mockup, and a one-page Programming Vision—plus a cryptographic **Filmmaker Ripcord** so contributors retain control over takedown timing.

---

## Technical Architecture (Traffic-vs.-Playout)

The prototype separates **Traffic** (catalog curation, fixed wall-clock scheduling, and ripcord administration) from **Playout** (synchronized linear viewing with graceful standby fallbacks and non-destructive graphics):

```text
  [ Traffic Control: admin/traffic.html ]            [ Filmmaker Portal: ripcord.html ]
             │                                                       │
             ├── catalog.json          (master indie catalog)        │
             ├── standby_audio.json    (Birmingham standby music)    │
             └── schedule.json         (fixed-grid UTC manifest)     └── overrides.json (suppressions)
                       │                                                       │
                       └───────────────────────┬───────────────────────────────┘
                                               ▼
                             [ Linear Playout Client: index.html ]
                             • UTC wall-clock sync + 1Hz broadcast clock
                             • Pre-load & 15s polling of overrides.json
                             • Strict Schedule Locking (zero downstream shift)
                             • Music-Over-Logo Standby Slate + 5s audio fade
                             • Toggleable BUT corner bug + automated chyrons
```

### Implemented Prototype Modules

1. **Fixed-Grid Schedule Manifest (`schedule.json`) & Override Layer (`overrides.json`)**
   - Explicit wall-clock `start_utc` / `end_utc` timestamps, metadata (`film_id`, `title`, `director`, `year`, `credits_handle`, `runtime_sec`, `media_url`), and `manual_pin` flags.
   - `overrides.json` is polled before loading any media asset and every 15 seconds, honoring `effective_after_utc` and `allow_finish_if_active`.
   - **Strict Schedule Locking (`js/scheduler.js`):** Suppressed or early-ending programs fall back to the Standby Slate and never pull downstream `start_utc` blocks forward.
2. **Music-Over-Logo Standby Slate (`standby_audio.json`, `js/standby-audio.js`)**
   - Retro-broadcast CRT/scanline dark canvas with an editable SVG emblem container (`#vulcan-line-art-slot` in `index.html` and `assets/but-logo.svg`) ready for custom Vulcan line-art.
   - Live wall-clock countdown (`NEXT PROGRAM: [Next Valid Title] IN HH:MM:SS`) computed from the next unsuppressed program in `schedule.json`.
   - Dual-deck shuffled standby audio pool with track-to-track crossfades, automatic 5-second fade-out into the next scheduled slot, and a corner audio credit bug (`♪ [Track Title] — [Artist]`).
3. **Secondary Events (Non-Destructive Broadcast Graphics)**
   - Persistent, toggleable **BUT corner bug** during active playback (`B` key or top-bar `Bug` button).
   - Automated HTML/CSS **lower-third credit chyrons** triggered at `start + 15s` and `end - 30s` directly from `schedule.json` so source video files never need baked-in text.
4. **Static-Friendly Traffic & Ripcord Tools (`admin/traffic.html`, `ripcord.html`)**
   - Manage `catalog.json` and `standby_audio.json`, pin programs onto a visual 24-hour UTC timeline grid showing automatic Standby Slate gaps, and export updated `schedule.json`.
   - Generate HMAC-SHA256 signed filmmaker ripcord URLs tied to a `film_id` and update `overrides.json` without a backend server.

---

## Roadmap / Next Steps

- [ ] Draft the one-page **Programming Vision** document for filmmaker outreach
- [ ] Build the content inventory spreadsheet (title, runtime, rights/license status, notes) and lock initial programming cadence (nightly block, weekend block, or 24/7 loop)
- [ ] Replace placeholder assets with self-owned shorts, vetted CC/PD indie works, Birmingham instrumental standby tracks, and custom Vulcan line-art
- [ ] Begin filmmaker outreach for non-binding expressions of interest and workflow feedback from local broadcast/traffic contacts
- [ ] Migrate media delivery and automated playout operations to a dedicated paid server for public launch

---

## Local Development & Testing

No build step is required. Serve the repository root with any static HTTP server:

```powershell
python -m http.server 8000
```

Open `http://localhost:8000/index.html` (playout), `http://localhost:8000/admin/traffic.html` (traffic scheduler), or `http://localhost:8000/ripcord.html` (ripcord portal).

Run the automated scheduler & ripcord test suite (Node.js 18+):

```powershell
node --test tests/verify.mjs
```

### Monitor Controls

| Action | Keyboard | Gamepad |
| :--- | :--- | :--- |
| **Mute / Unmute** | `M` | `Y` |
| **Toggle Corner Bug** | `B` | — |
| **Schedule Info Drawer** | `I` | `X` |
| **Lean-In Fullscreen** | `F` | `Select` |
| **Dismiss / Exit** | `Esc` | `B` |
