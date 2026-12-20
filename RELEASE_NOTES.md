## v4.6.0 — Fan control, slideshow pause/play, smarter dashboard recovery (2026-12-20)

### New (community PR #8 by @yetiteam1972)
- **Case fan control** (`command_fan`): sets where speed step 1 starts (`temperature`, 20–80 °C) and a minimum step that always runs (`level`, 0 = automatic) for the `gpio-fan` / `pwm-gpio-fan` overlays; values persist in the config and are re-applied at boot. On PWM fans the app regulates the steps itself (base +5 °C per step, 5 °C hysteresis; kernel trips parked at a safe 80 °C, "critical" never touched) and publishes the **Fan** / **Fan Speed** sensors
- Fan sysfs access out of the box: `scripts/udev/` rule + helper give the fan files to group `gpio` (`install.sh` installs them on the raspi profile and adds the desktop user to the group); README "Case fan" section, and an `EACCES` failure now points to it
- **Slideshow pause/play**: `command_media` also accepts `pause` and `play` (ha-media-card internals, guarded — no-op if absent; second identical command is a no-op)

### Improved
- Dashboard recovery: a WebSocket blip no longer reloads the dashboard — probe → reconnect → reload only as a last resort
- The blank screen-off overlay now covers the whole screen on Wayland instead of leaving the bottom strip visible

## v4.5.3 — Update status and remote update from Home Assistant (2026-12-17)

### New
- Two entities on the companion's HA device: **Update State** (`sensor`: `unknown`, `up_to_date`, `available`, `downloading`, `installing`, `restart_required`, `restarting`, `error`, with the attributes `installed_version`, `latest_version`, `release_url`, `last_check`, `source`, `started_at`, `error`, `restart_mode`) and **Update Available** (`binary_sensor`, device class `update`)
- Notify commands `command_app_update_check` (refresh the two entities) and `command_app_update` (optional `tag`, default: latest tag): installs from GitHub exactly like the ⚙ menu and restarts; on kiosk hosts (`COMPANION_KIOSK=1`) the state ends in `restart_required` and the panel asks for a manual restart
- Periodic update check every `updateCheckHours` hours (default 6, `0` disables it), in addition to the check 15 s after boot
- `src/updater.js` reports the update stages through an optional progress callback; unit tests for its pure helpers in `test/updater.test.js` (`node test/updater.test.js`)

### Fixed
- The icons of the companion's entities in HA: every state update sent without `icon` made `mobile_app` fall back to its default (`mdi:cellphone`), so no sensor ever showed its own icon. The icon now travels with each state update.

## v4.5.2 — Log rotation (2026-12-15)

### Fixed
- `app.log` is rotated to `app.log.1` (one previous log kept) once it exceeds 10 MB. It used to grow without limit — 30 MB on a panel after two months

## v4.5.1 — Small fixes (2026-12-15)

### Fixed
- ⚙ menu → Channels: the ✕ delete button did nothing (invalid selector, no click handler)
- Push URL registration at startup: one request at a time, every 2 s for about the first 60 attempts and then every 60 s until HA accepts — if HA stayed down longer than 2 minutes at boot the push URL stayed stale until the next restart. A loopback URL is never registered
- `update_registration` outcome is judged by HTTP status; a failed attempt is logged as FAILED (it was logged as "Updated") and the push token is no longer written to the log

## v4.5.0 — Push hardening + community fixes (2026-12-15)

### Fixed
- Endless token refresh loop with long-lived tokens: `setTimeout` overflows above ~24.8 days and fired after 1 ms, refreshing the token ~1000×/s (high CPU, GBs of log). Long delays now re-check after ~25 days
- Parameterised commands (`navigate`, `dnd`, `brightness`, …) received over the HTTP push endpoint did nothing: the nested `data` key is now merged, same as the websocket path
- `command_screen_off` in `alwaysOn` mode was undone 5 s later by the display tick: a forced-off screen now stays off until a wake (HA `command_screen_on`, touch/input)
- Push server now **requires** the push token on every request (missing/wrong token → 403, nothing executed). HA always sends it
- Push commands local fixes (30/11): `command_wg_up` acted as "down" when only `message` was sent; the push_url is now re-registered at boot until HA accepts it

### New
- Notify commands: `command_fullscreen`, `command_window`, `command_media`, `command_reboot`, `command_shutdown`
- Opt-in `config.hideSidebar`: hides the HA sidebar via HA's own dock mode

Credits: yetiteam1972 (PR #7)

## v4.4.3 — Startup update check in log (2026-11-16)

- 15s after boot the app logs one line: "[Updater] up to date (vX)" or "[Updater] UPDATE AVAILABLE: vX (current vY)" — remote log monitoring immediately shows a lagging panel.

## v4.4.2 — Correct self-restart under systemd + update toast (2026-11-16)

- Fixed: after an in-panel update the app did not come back when running as a systemd service — exit(0) is not a failure and relaunch children die with the cgroup cleanup. It now exits with code 1 so Restart=on-failure restarts the unit; standalone runs still relaunch, cage kiosks ask for a manual restart
- After a successful update+restart the panel shows a confirmation toast "✓ Aggiornato a vX.Y.Z"

## v4.4.1 — Updater housekeeping (2026-11-16)

- After each self-update the app now removes old extract dirs and tarballs and prunes update backups older than 7 days — repeated in-panel updates never fill the SD card.

## v4.4.0 — In-app self-updater (2026-11-16)

### New: update from the panel (⚙ menu → Updates)
- "Check updates" now reads the latest git TAG (several releases shipped tag-only; /releases reported a stale v4.1.4)
- If a newer version exists, a **⬇ Update to vX.Y.Z** button appears: tap twice to confirm
- The app downloads the tag tarball from GitHub, backs up src/ + package.json (src.bak-<timestamp>), replaces the code, syntax-checks the new main.js, then restarts itself — no SSH needed
- Only src/ and package.json are touched: node_modules and ~/.config are never modified
- Kiosk-cage hosts (COMPANION_KIOSK=1 in the wrapper) get "updated — restart the panel" instead of a self-restart

### Fixed
- v4.3.5: Electron crash dialog "WebSocket was closed before the connection was established" on panels while HA restarts (safeCloseWs + uncaughtException/unhandledRejection safety net)
- v4.3.6: cold-boot self-healing — panels booting while local docker HA is still down now retry (did-fail-load handler + injection chain catch); command_reload_dashboard reloads the full chain
- command_wg_up/down (remote assistance tunnel) merged into the main codebase: the mini-PC no longer needs a local fork, and self-update is safe there too

## v4.3.0 — Adaptive display strategy (2026-11-11)

### New: displayStrategy (auto | real | overlay), default auto
- **auto** picks the blanking mode by TOUCH BUS, before ever blanking:
  - touch on internal bus (i2c/DSI, e.g. Raspberry 7" DSI) or no touch at all
    -> native power-off (DPMS) with touch wake
  - USB touch detected (e.g. Elecrow 10.1" with ILITEK — cuts the touch
    controller when the HDMI signal stops) -> black overlay, touch stays alive
- Decision is persisted per panel (displayBackend) and shown in the log
- 'real' / 'overlay' force a mode; legacy displayRealOff=true still forces real

### Why
- Fleet panels with USB touch can never wake by touch after a real power-off
  (hardware behavior, verified). auto guarantees the touch survives on every
  panel without manual configuration.

## v4.2.0 — Real display power off (2026-11-11)

### New backend: GNOME screensaver (D-Bus)
- On GNOME/Wayland desktops the display now blanks via `org.gnome.ScreenSaver` —
  the monitor goes to REAL standby (verified: backlight off, not a black window)
- Backend order: wayland (wlr-randr) -> gnome (D-Bus) -> x11 (xrandr) -> overlay

### New option: displayRealOff
- `"displayRealOff": true` in config.json: the panel uses only native power-off;
  the black overlay fallback is DISABLED (if native off fails, an error is logged and
  the screen stays on — no silent fake-off)
- With displayRealOff the USB-touch self-heal is skipped: panels that cut touch power
  on DPMS-off keep REAL off; wake via HA commands/presence instead of touch

### Kiosk hardening (from field testing)
- `--password-store=basic` for Electron under autologin (no GNOME keyring prompt)

## v4.1.0 — HA-controlled display + desktop icon (2026-11-10)

### Screen control from Home Assistant
- `notify.mobile_app_<device>` commands now use the TouchSense controller: `command_screen_on` / `command_screen_off` force the display on/off regardless of displayMode (perfect for automations, e.g. light on -> screen on)
- New `binary_sensor.<device>_display_state` (device_class power) pushed to HA, refreshed immediately on every blank/restore
- Pair them with a template switch or an automation: light ON -> `command_screen_on`, light OFF -> `command_screen_off`

### Desktop integration
- Application launcher (.desktop + icon) auto-installed at first run into `~/.local/share/applications` and onto the Desktop folder (localized) — the panel app is now reachable like any normal Linux app

### Compatibility
- TouchSense v4.0.0 modes unchanged: alwaysOn / touchWake / presenceWake

## v4.0.0 — TouchSense (2026-11-10)

### New: TouchSense display modes
- **Touch Wake** — the panel goes dark after an inactivity timeout and wakes instantly on any touch/input
- **Presence Wake** — the panel follows a Home Assistant presence sensor (PIR, mmWave, person) and also wakes on touch
- Configurable from the on-panel Settings overlay (Display section) and the tray menu: mode, timeout (1/5/10/30 min), presence entity — i18n IT/EN/DE

### Robust display power backends (auto-detected, self-healing)
- Wayland (wlr-randr), X11 (xrandr), and a pure overlay fallback that works on any Debian amd64/ARM64
- Panels that cut power to their USB touch controller on DPMS-off are detected automatically: the app learns and persists the safe backend per host (displayBackend in config.json)
- Wake input is captured at evdev level (works with the display off); watchers survive USB hotplug

### Critical fix: evdev reads were starving the Electron main process
- Reading /dev/input with fs streams saturated the libuv threadpool, breaking DNS/HTTP in the main process (login 'Connection timeout')
- Watchers now use dedicated helper processes (epoll pipes): zero threadpool usage

### Fixes
- Display ON/OFF overlay buttons now use the new controller (vcgencmd/xset did nothing on Wayland)
- Overlay blank window only used when real DPMS-off is unavailable; screen restored on quit

# Release Notes

## v2.5.0 (2026-06-08)

### Bug Fixes
- **WS reconnect storm** — when HA returns 502, the companion no longer opens 15-20 parallel WebSocket connections. Added `wsConnecting` guard and `cleanupWs()` to ensure single-connection reconnect.
- **Dashboard shows login page after HA restart** — `loadDashboard()` now reloads config from disk (`config = loadConfig()`) and uses `auth.getAccessToken()` instead of stale `config.token` for localStorage injection.
- **WebView stuck on HA login page** — added `did-navigate` listener that detects HA `/auth/authorize`, `/auth/login`, `/auth/token` URLs and auto-reloads the dashboard with a fresh token after 1 second.
- **HA 2026.6.x sensor payload breaking change** — `register_sensor` now sends `unique_id` + `state` + `type` + `name` + `icon` only (no `device_class`, `state_class`, `unit_of_measurement`). `update_sensor_states` strips to `unique_id` + `state` + `type`.

### Compatibility
- Home Assistant 2026.6.x (required due to mobile_app webhook API changes)
- Home Assistant 2025.x and earlier may still work but sensor registration behavior differs
