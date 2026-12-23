# 1080p Hockey Broadcast Scorebug & Live Producer Studio (V11m)

## V11m Update
1. **100% Dynamic Opponent Sync Across All Intro, Pregame, Lineup & Ticker Graphics**: Upgraded `Full-Screen Intro Open` (`tk-intro`) and matchup slates to dynamically display **both Home & Away logos** (`VS`) and dual team-color glow, ensured `Pregame Hype Show` displays the opposing team across every slide (Matchup Preview, Custom Hype Cards, Starting Lineup, and Player Spotlight flips), auto-synced Away Full Name when editing Away Short Name from the default placeholder, added cache-busting + 512px crest uploads + broken-logo monogram fallbacks, and enabled dynamic `{HOME}`/`{AWAY}` tokens in Bottom Ticker messages.
2. **Producer Quality-of-Life Additions**: Added a 1-click **Switch Opponent (Saved Teams)** dropdown, inline Away quick-edit fields, and **Warmup Countdown Presets** (`15m`, `10m`, `5m`, `3m` + Start/Pause) inside the Pregame Hype card, a 1-click **Swap Home / Away** button in Active Teams, and live slideshow keyboard hotkeys (`←` / `→` Prev/Next, `P` Pause/Resume).

## V11l Update
1. **Dynamic Pregame Hype & Game Preview Slideshow**: Full-screen 1080p pregame broadcast show that dynamically blends Home & Away team colors and logos (`Matchup Preview` battle slate, optional custom `Hype / Keys to the Game` preview cards, embedded `Starting Lineup`, and automatic flip-through of your `Players` with ~50% larger photos and jersey sponsors), complete with live pregame countdown clock, broadcast sponsor rotation, and Prev/Pause/Next Studio controls.

## V11k Update
1. **Intermission Player Spotlight Slideshow**: Full-screen 1080p rotating player spotlight with larger player cutout staging (~50% bigger), jersey #, name, position/talking points, team crest, live score pill, broadcast sponsor badge, and live Prev/Pause/Next studio controls.
2. **Per-Player Jersey Sponsors (2 per Player)**: Added `Jersey Sponsor 1` and `Jersey Sponsor 2` fields on both Home Roster players (including inline Edit and CSV import/template) and custom Slideshow slides, automatically synced and displayed on the Player Spotlight Slideshow and Full-Screen Player Goal Takeover.

## V11j Update
1. **Top / Bottom Full Bar Scoreboard Segmented Toggle**: Added dedicated one-tap `Full Bar: Top | Bottom` segmented toggle controls in both the Game Mode toolbar and Setup & Layout (with top-bar-aware default position reset and updated Broadcast Bar labels).
2. **Sync, Clock & Overlay Bug Fixes**: Fixed the `Auto-Pop Goal Banner` checkbox bug, ensured goals always sync even when auto-banners are off, fixed Studio SSE reconnect/wake resync, prevented sleeping tabs from rewinding a running clock, hardened asset deletion/rename against non-media files (like `manifest.json`), prevented stale image error callbacks, blocked hotkeys behind the Broadcast PIN modal, and fixed simultaneous banner + takeover `LIVE` pad indicators.
3. **Server & Client Performance Improvements**: Consolidated SSE heartbeats into a single per-room loop with client deduplication and dead-socket cleanup, made asset uploads non-blocking atomic writes, pre-warmed compressed `index.html` caching with `/favicon.ico` handling, separated clock ticks from full scorebug DOM updates, memoized producer controls/trigger pads/positions, and added lazy thumbnail loading with `DocumentFragment` batching.

## V11i Update
1. **Top / Bottom Scorebar Position Toggle & Incorporated Sponsor Logo**: Toggle the full-width broadcast bar/ticker between Bottom and Top of screen (with updated drag-snap guides), and switch the sponsor rotator between the draggable Floating Corner Box or docked directly inside the right side of the full-width broadcast bar and compact scorebug.

## V11b Update
1. **Larger Goal Takeover Cutout & Pregame Starting Lineup**: Enlarged the full-screen goal takeover player photo by 50% with text layered cleanly over the bottom edge, and added a Hounds Starting Lineup selector (LW, C, RW, LD, RD, G) with a 1080p pregame overlay.

## V11a Update
1. **Centered Player Cutouts & Full-Screen Goal Takeover**: Fixed cutout clipping above the TSN/ESPN goal bar, centered player photos in their frames, and added an optional Full-Screen Player Goal Takeover when a Hounds player has a photo.

## V11 Update
1. **Optional TSN/ESPN Hounds Player Cutout Goal Overlay**: Upload transparent PNG cutouts for Hounds players in Setup (saved to `/assets/player/`), toggle the optional broadcast cutout overlay on/off (Home / Hounds only), and preview player goal graphics before puck drop.

## V10 Update
1. **Home Roster & Player Goal Graphics**: Import the Home roster from CSV (`number,name,photo`), select the scorer after a Home goal, and show their photo, jersey number, and name in the goal strip.
2. **Visible Version Stamp**: The Producer Studio and Phone Scorekeeper show `V11m · UPDATED 2026-12-23` so you can confirm which build is open.

## Existing Features
1. **Built-In Live Sync & Flat-File JSON Store (`/data/`)**: Zero external database setup required — room state, team presets, and `/assets/` uploads persist locally in `/data/` and stream live to Moblin (`?overlay=true`) and Rinkside Scorekeepers (`?mode=keeper`) over HTTPS Port 443 SSE + REST.
2. **Popup `/assets/` Media Library & Browser**: Visual thumbnail browser listing all files in `/assets/` so you can reuse logos, sponsor badges, and custom graphics across Home, Away, Sponsors, Custom Pads, and Saved Teams without re-uploading.
3. **Saved Teams & Opponent Presets Library**: Save league and tournament opponents once (name, color, `/assets/` logo) and swap Home or Away in 1 click before puck drop.
4. **Rinkside Phone Scorekeeper Mode (`?mode=keeper`)**: Thumb-friendly mobile controller URL with large Goal, SOG, Clock, Period, and PP/EN controls for a second operator in the stands.
5. **Undo Stack & One-Click Match Export**: Instant undo (`Ctrl+Z`) for accidental taps plus period-by-period scoring log and 1-click Match Summary export (`.txt` / `.json` / clipboard).

## Hosting Modes
- **Node.js Live Server (`npm install && npm start`)**: Full cross-device real-time sync between Producer Studio, Moblin (`?overlay=true`), and Rinkside Phone Scorekeeper (`?mode=keeper`), plus server-side `/assets/` uploads and flat-file `/data/` persistence.
  - **Single Persistent Volume (`/storage`)**: On Railway, attach one Volume mounted at `/storage` (Railway sets `RAILWAY_VOLUME_MOUNT_PATH` automatically), or set `STORAGE_DIR=/storage` on Render, Fly.io, Docker, or Raspberry Pi. Both `/data` (room snapshots & saved teams) and uploaded `/assets` live on the volume, while committed GitHub `/assets` remain available too.
  - **Optional Broadcast PIN (`ADMIN_PIN`)**: Set `ADMIN_PIN` in your host's environment variables to require a PIN in Studio and Phone Scorekeeper while keeping Moblin (`?overlay=true`) completely open and read-only.
- **GitHub Pages (Static Mode)**: Automatically detected when no Node backend is present. Works with zero errors for same-browser overlays, Undo + Match Export, `localStorage` Saved Teams, and `/assets/` browsing via `assets/manifest.json` + local browser uploads. Note: GitHub Pages only serves static files, so live cross-device Moblin / Phone Scorekeeper syncing requires running `server.js` on a Node host.
