# HA Linux Companion

Home Assistant companion app for Linux touchscreen panels — built with Electron.

![License](https://img.shields.io/badge/license-MIT-blue)

---

## About This Project

This application was **designed and developed by an AI Agent** — [OpenClaw](https://github.com/openclaw/openclaw) powered by the **Z.AI** model.

The agent had **direct access to real local resources**: Home Assistant instance, Raspberry Pi hardware (SSH, sensors, display), network infrastructure, and live logs. This enabled deep understanding of real-world issues — from token refresh race conditions to WebSocket authentication loops on embedded Linux devices — and allowed the agent to write, deploy, test, and iterate on fixes autonomously.

**Human supervision** by [SimoneB79](https://github.com/SimoneB79): testing on physical hardware, debugging, and validation on actual Raspberry Pi touchscreen panels.

---

## 🖐️ What's new in v4.0.0 — TouchSense

**TouchSense** brings tablet-like display behaviour to your panel:

- 🖐 **Touch Wake** — screen goes dark after an idle timeout and **wakes instantly at the first touch**
- 📍 **Presence Wake** — screen follows an HA presence sensor (PIR/mmWave/person), wakes on touch too
- 🔋 Real screen-off via **Wayland (wlr-randr)** or **X11 (xrandr)**, with automatic black-overlay fallback
- 🧠 **Self-healing**: panels that power-cut their USB touch controller on DPMS-off are detected once and remembered — the touch never dies again
- ⚙️ Configurable on the panel itself: mode, timeout, presence entity (IT/EN/DE)

See [Release Notes](RELEASE_NOTES.md).

## Features

- **Self-update from the panel** (v4.4.0): the ⚙ menu checks the latest GitHub tag and can download, install and restart the app on its own — no SSH required
- **Update status in HA** (v4.5.3): the device exposes the **Update State** sensor and the **Update Available** binary sensor; `command_app_update` installs the latest tag from an automation or script

- 🔐 **Login** — Username/password + 2FA/MFA, or long-lived token
- 🔑 **Persistent sessions** — OAuth2 token management with proactive refresh, survives reboots
- 📱 **Device registration** — Registers as `mobile_app` in HA integrations
- 📊 **System sensors** — CPU temp, CPU%, RAM%, disk%, uptime, IP, display state
- 🔔 **Push notifications** — Real-time via WebSocket with priority, channels, and custom sounds
- 🎛️ **Settings overlay** — Volume, brightness, Bluetooth, clock, right on the dashboard
- 🔄 **Auto-reconnect** — Health monitor detects HA restarts and reconnects automatically
- 🔒 **Self-signed certs** — Works with local HTTPS (Caddy, Nginx)
- 🖥️ **Fullscreen kiosk** — Optimized for 7" and 10" touch panels
- ⌨️ **On-screen keyboard** — With shift, CAPS, symbols, URL shortcuts

## Supported Hardware

- Raspberry Pi 4/5 (arm64) with touchscreen
- Any Linux with X11/Wayland + Electron support

## Quick Start

```bash
git clone https://github.com/SimoneB79/ha-linux-companion.git
cd ha-linux-companion
npm install
npm start
```

## System Install (Raspberry Pi)

```bash
chmod +x install.sh
sudo ./install.sh
```

Creates a systemd user service for auto-start on boot.

## Settings Menu

Tap the ⚙ gear icon (top-right of dashboard) to access:

| Control | Description |
|---------|-------------|
| Clock | System time, date, CPU temperature |
| Display | Brightness, ON/OFF, night scheduling |
| Audio | Volume, mute, output selector (HDMI/jack/BT) |
| Network | WiFi SSID, signal strength, IP, gateway, DNS |
| Bluetooth | Scan and connect devices |
| Hardware | Board model, CPU temp/freq, RAM, disk, OS, kernel, serial |
| CPU Governor | Performance / powersave / ondemand |
| Notifications | Enable, sound, DND, duration, melody, channels |
| Updates | Check GitHub releases (stable + dev) |
| Reboot / Shutdown | System power controls |
| Reload | Refresh the HA dashboard |
| Fullscreen | Toggle fullscreen mode |
| Logout | Clear config and return to login |
| Exit | Quit the app |

## Sensors Published to HA

| Sensor | Type | Unit | Icon |
|--------|------|------|------|
| CPU Temperature | sensor | °C | `mdi:thermometer` |
| CPU Usage | sensor | % | `mdi:cpu-64-bit` |
| RAM Usage | sensor | % | `mdi:memory` |
| RAM Free | sensor | MB | `mdi:memory` |
| Disk Usage | sensor | % | `mdi:harddisk` |
| System Uptime | sensor | — | `mdi:clock` |
| IP Address | sensor | — | `mdi:ip-network` |
| Display State | binary_sensor | on/off | `mdi:monitor` |
| Update State | sensor | state + attributes (see below) | `mdi:package-up` |
| Update Available | binary_sensor | on/off | `mdi:update` |

The icon is sent with every state update: without it Home Assistant falls back to `mdi:cellphone`.

### App update status in Home Assistant

Two entities on the companion's device report the self-updater:

- **Update State** (`sensor`): `unknown` before the first check, then `up_to_date`, `available`, `downloading`, `installing`, `restart_required` (kiosk hosts need a manual restart), `restarting` or `error`. Attributes: `installed_version`, `latest_version`, `release_url`, `last_check`, `source` (`boot`, `schedule`, `menu`, `ha`), `started_at`, `error`, `restart_mode` (`manual`, `systemd`, `auto`).
- **Update Available** (`binary_sensor`, device class `update`): on when a newer GitHub tag exists.

The app checks the latest tag 15 s after boot and then every `updateCheckHours` hours (default 6).

## Configuration

Stored in `~/.config/ha-linux-companion/config.json`:

```json
{
  "url": "https://homeassistant.local:8123",
  "token": "***",
  "deviceName": "My Panel",
  "deviceId": "...",
  "webhookId": "...",
  "registered": true,
  "fullscreen": true,
  "hideSidebar": false
}
```

| Key | Default | Description |
|-----|---------|-------------|
| `fullscreen` | `true` | Start in kiosk fullscreen (any value other than `false`) |
| `hideSidebar` | `false` | Hide the HA sidebar for good using HA's own "always hidden" dock mode. The header's menu button still opens it |
| `updateCheckHours` | `6` | Hours between automatic update checks (the first one runs 15 s after boot). `0` disables the periodic check |

### Push endpoint security

The built-in push server listens on `0.0.0.0` (random port) and can run commands, including `command_reboot` and `command_shutdown`. Every request **must** carry the push token that Home Assistant stores in the device registration; requests with a missing or wrong token are rejected with `403` and nothing is executed. The token is regenerated at every app start and pushed to HA automatically.

## Notifications

Real-time push notifications from Home Assistant, displayed as toast overlays on the dashboard.

### Sending notifications

Use the companion's notify entity: the action `notify.send_message` with `entity_id` (older HA versions expose the legacy service `notify.mobile_app_<device_name>`):

```yaml
action: notify.send_message
target:
  entity_id: notify.pannello
data:
  title: "🔔 Alert"
  message: "Front door opened!"
  data:
    priority: high
    push_sound: warning
    channel: alarm
    channel_name: Allarmi
```

### Toast overlay

- Custom HTML/CSS toast injected into the Lovelace dashboard
- Animated slide-in/out with progress bar for auto-dismiss
- Up to 3 stacked toasts
- Priority levels: `urgent` (persistent + action button), `high`, `default`, `low`, `min`
- Color-coded borders: 🔴 urgent, 🟡 high, 🔵 default, ⚪ low, ⚫ min

### Notification settings (⚙ menu)

| Setting | Description |
|---------|-------------|
| Enable | Toggle all notifications |
| Sound | Toggle notification sounds |
| Do Not Disturb | Silence everything |
| Popup duration | 4s / 6s / 10s / Never |
| Melody | Default / Success / Warning / Error / Custom |

Custom sounds: place `.wav`, `.ogg`, `.mp3`, or `.flac` files in `~/.config/ha-linux-companion/sounds/`.

### Channels

Notifications can be organized into channels via `data.channel`. Channels are **auto-created** when HA first sends a notification with that channel ID. Each channel can be individually:

- Enabled / disabled
- Assigned a custom sound
- Assigned a priority override

Channel settings persist in `~/.config/ha-linux-companion/channels.json` and are configurable from the overlay menu.

## Notification Commands

Control the panel remotely from any Home Assistant automation by sending commands instead of regular notifications:

| Command | Description | Data |
|---------|-------------|------|
| `command_screen_on` | Turn display on | — |
| `command_screen_off` | Turn display off | — |
| `command_screen_brightness_level` | Set brightness % | `brightness: 0-100` |
| `command_volume_level` | Set volume | `volume_level: 0.0-1.0` |
| `command_dnd` | Toggle Do Not Disturb | `dnd: true/false` |
| `command_bluetooth` | Bluetooth on/off | `bluetooth: turn_on/turn_off` |
| `command_update_sensors` | Force sensor update | — |
| `command_open_url` | Navigate to URL | `url: "https://..."` |
| `command_navigate` | Navigate HA path | `navigate: "/lovelace/0"` |
| `command_restart_app` | Restart the app | — |
| `command_reload_dashboard` | Reload dashboard | — |
| `command_set_wallpaper` | Set background image | `url: "https://..."` |
| `command_set_theme` | Set HA theme | `theme: "theme_name"` |
| `command_wg_up` / `command_wg_down` | Remote-assistance tunnel on/off (`/usr/local/bin/ws-wg`, no-op if absent) | — |
| `command_fullscreen` | Fullscreen on/off/toggle, persisted | `fullscreen: "turn_on" \| "turn_off" \| "toggle"` |
| `command_window` | Minimize / restore the app window | `window: "minimize" \| "restore"` |
| `command_media` | Next / previous / pause / play on every slideshow card (`<media-card>`) on the dashboard (see note below) | `media: "next" \| "previous" \| "pause" \| "play"` |
| `command_fan` | Case fan: temperature where speed step 1 starts, and a minimum step that always runs; persisted (needs sysfs access, see [Case fan](#case-fan-raspberry-pi)) | `temperature: 20-80`, `level: 0-4` (0 = automatic) |
| `command_reboot` | Reboot the device (logind, or `sudo -n`) | — |
| `command_shutdown` | Power off the device (logind, or `sudo -n`) | — |
| `command_app_update_check` | Check the latest GitHub tag and refresh the update entities | — |
| `command_app_update` | Download and install an update from GitHub, then restart (manual restart on kiosk hosts) | `tag: "v4.5.3"` (optional, default: latest) |

Command parameters go under `data`, both over websocket and over the HTTP push endpoint. On HA 2024.8 and later the companion's notify target is an entity (`notify.pannello` here): call the action `notify.send_message` with `entity_id`. Older versions expose the legacy service `notify.mobile_app_pannello`.

Example — turn off display at night:
```yaml
automation:
  - alias: "Panel display off at night"
    trigger:
      - platform: time
        at: "23:00:00"
    action:
      - action: notify.send_message
        target:
          entity_id: notify.pannello
        data:
          message: command_screen_off
```

Example — dim brightness in the evening:
```yaml
action: notify.send_message
target:
  entity_id: notify.pannello
data:
  message: command_screen_brightness_level
  data:
    brightness: 30
```

Example — update the companion from a Home Assistant script:
```yaml
action: notify.send_message
target:
  entity_id: notify.pannello
data:
  message: command_app_update
```

`command_app_update` does what the ⚙ menu's update button does (an optional `tag` under `data` pins the version). The progress shows in the **Update State** sensor; on kiosk hosts the state ends in `restart_required`. On HA 2026.12 the companion's notify target is an entity (`notify.pannello`, action `notify.send_message` with `entity_id`); older versions expose the legacy service `notify.mobile_app_pannello`.

### Slideshow pause / play

`command_media` with `pause` / `play` calls internals of [ha-media-card](https://github.com/markaggar/ha-media-card) (`_isPaused`, `_setPauseState`, `_pauseTimer`, `_resumeTimer`). The command checks that they exist and does nothing otherwise, but a card update may rename them and stop pause / play from working; `next` / `previous` are not affected.

### Case fan (Raspberry Pi)

`command_fan` drives a fan set up with the `gpio-fan` (on/off) or `pwm-gpio-fan` (4 speeds) overlay, and the app publishes the **Fan** and **Fan Speed** sensors for it. The kernel keeps the fan's files in sysfs root-only, so the app needs write access to the "active" `trip_point_*_temp` files of `thermal_zone0` and, for the 4-speed fan, to the cooling device's `cur_state`. Without it the command does nothing and `app.log` shows `[Fan] failed: EACCES`.

`install.sh` sets this up on Raspberry Pi: it installs the udev rule `scripts/udev/90-ha-linux-companion-fan.rules` with its helper, which give the files to group `gpio`, and adds the desktop user to that group. For a manual install:

```bash
sudo install -m 0755 scripts/udev/ha-linux-companion-fan-access /usr/local/sbin/
sudo install -m 0644 scripts/udev/90-ha-linux-companion-fan.rules /etc/udev/rules.d/
sudo usermod -aG gpio "$USER"
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=thermal --action=change
```

Log out and back in (or reboot) so the new group applies. The "critical" trip point is never made writable, and the app never sets a trip above 80 °C, so the kernel still cools the SoC if the app stops.

Example — fan from 50 °C, at least step 1:
```yaml
action: notify.send_message
target:
  entity_id: notify.pannello
data:
  message: command_fan
  data:
    temperature: 50
    level: 1
```

## Architecture

```
src/
├── main.js       # Electron main process: HA client, auth, sensors, notifications, system controls
├── auth.js        # OAuth2 token management with proactive refresh
├── preload.js     # IPC bridge (haCompanion API)
└── views/
    ├── login.html # Login UI with on-screen keyboard
    ├── overlay.js # Settings overlay with notification/channel config
    ├── toast.css  # Toast notification styles (priority colors, animations)
    └── toast.js   # Toast overlay injected into HA dashboard
```

## Building

```bash
npm run dist
```

## License

MIT
