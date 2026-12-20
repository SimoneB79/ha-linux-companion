/**
 * HA Linux Companion — Electron Main Process
 * Professional Home Assistant companion for Linux panels
 */

const { app, BrowserWindow, ipcMain, Tray, Menu, shell, dialog, screen, Notification } = require('electron');
const path = require('path');
const updater = require('./updater');
const url = require('url');
const fs = require('fs');
const https = require('https');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const si = require('systeminformation');
const auth = require('./auth');
const { DisplayController } = require('./display');

// ── Config ──
const CONFIG_DIR = path.join(os.homedir(), '.config', 'ha-linux-companion');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const APP_VERSION = app.getVersion();

let mainWindow = null;
let tray = null;
let sensorInterval = null;
let config = null;
let displayCtrl = null;
let blankWindow = null;

// ── App update status (published to HA, see updater.statusSensors) ──
const updateStatus = {
  state: 'unknown',   // one of updater.UPDATE_STATES
  latest: null,       // { tag, name, url }
  lastCheck: null,    // ISO timestamp
  source: null,       // boot | schedule | menu | ha
  startedAt: null,    // ISO timestamp of the running update attempt
  error: null,
  busy: false,        // an update is being downloaded or installed
};
let updateStatePushTimer = null;
let updateCheckTimer = null;

// Use auth module for config management
function loadConfig() { return auth.loadConfig(); }
function saveConfig(data) { return auth.saveConfig(data); }

// ── HA API Client ──
class HAClient {
  constructor(baseUrl, token) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.deviceId = null;
    this.webhookId = null;
  }

  async request(method, path, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(this.baseUrl);
      const isHttps = parsed.protocol === 'https:';
      const lib = isHttps ? https : http;

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: path,
        method: method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        rejectUnauthorized: false,
      };

      if (this.token && !headers.Authorization) {
        options.headers['Authorization'] = `Bearer ${this.token}`;
      }

      const req = lib.request(options, (res) => {
        let chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw), headers: res.headers });
          } catch {
            resolve({ status: res.statusCode, data: raw, headers: res.headers });
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(15000, () => { req.destroy(new Error('Connection timeout')); });

      if (body) {
        const data = typeof body === 'string' ? body : JSON.stringify(body);
        req.write(data);
      }
      req.end();
    });
  }

  async registerDevice(deviceName) {
    // Stable deviceId from MAC address — prevents duplicate registrations
    if (!this.deviceId) {
      const mac = getMacAddress();
      this.deviceId = crypto.createHash('sha256').update(mac || os.hostname()).digest('hex').substring(0, 32);
    }
    const deviceId = this.deviceId;
    this.deviceId = deviceId;
    try {
      const res = await this.request('POST', '/api/mobile_app/registrations',
        JSON.stringify({
          device_name: deviceName || os.hostname(),
          app_id: 'io.homeassistant.linux-companion',
          app_name: 'HA Linux Companion',
          app_version: APP_VERSION,
          os_name: 'Linux', os_version: os.release(),
          manufacturer: 'Raspberry Pi',
          model: os.hostname(),
          device_id: deviceId,
          supports_encryption: false,
          app_data: {
            push_url: `http://${getLocalIP()}:0/notify`,
            push_token: 'pending',
            push_websocket_channel: true,
          },
        }),
        { 'Content-Type': 'application/json' }
      );
      if (res.status === 201 && res.data) {
        this.webhookId = res.data.webhook_id || res.data.webhookId;
        this.cloudhookUrl = res.data.cloudhook_url || res.data.cloudhookUrl;
        log('[REG] status: ' + res.status + ' data: ' + JSON.stringify(res.data));
        return true;
      }
      log('[REG] failed: ' + res.status + ' ' + JSON.stringify(res.data));
    } catch (e) {
      log('[REG] error: ' + e.message);
    }
    return false;
  }

  async webhook(type, data = {}) {
    if (!this.webhookId) return null;
    try {
      const res = await this.request('POST',
        `/api/webhook/${this.webhookId}`,
        JSON.stringify({ type, data }),
        { 'Content-Type': 'application/json' }
      );
      log('[WEBHOOK] ' + type + ': ' + res.status);
      return res;
    } catch (e) {
      log('[WEBHOOK] error: ' + e.message);
      return null;
    }
  }

  async updateSensors(sensors) {
    if (!this.webhookId) return;

    // FIX 13/10/2026 (Simone AI): registra i sensori UNA volta sola.
    // Re-registrare a ogni ciclo rende le entità unavailable per ~5s
    // (pattern: unavailable→valore ogni 60s = flapping sensor.system_battery_soc ecc.)
    if (!this._sensorsRegistered) {
      for (const sensor of sensors) {
        await this.webhook('register_sensor', sensor);
      }
      this._sensorsRegistered = true;
      log('[Sensors] Registration completed once (' + sensors.length + ' sensors)');
    }

    // Then update states (strip registration-only fields). The icon must
    // travel with every state update: mobile_app fills in its default
    // (mdi:cellphone) when the key is missing and the entity reapplies it,
    // which is why no sensor ever showed its own icon. The attributes are
    // kept too when a sensor carries them (used by update_state).
    const states = sensors.map(s => {
      const st = { unique_id: s.unique_id, state: s.state, type: s.type };
      if (s.icon) st.icon = s.icon;
      if (s.attributes && typeof s.attributes === 'object') st.attributes = s.attributes;
      return st;
    });
    const res = await this.webhook('update_sensor_states', states);
    // HA answers 200 with a per-sensor result: log the rejected ones
    if (res && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      const bad = Object.keys(res.data).filter(k => res.data[k] && res.data[k].success === false);
      if (bad.length) log('[Sensors] rejected by HA: ' + bad.map(k => k + ' ' + JSON.stringify(res.data[k].error || {})).join('; '));
    }
  }

  // Update push_url for an existing registration
  async updatePushUrl(pushUrl, pushToken) {
    if (!this.webhookId) return;
    try {
      const result = await this.webhook('update_registration', {
        app_data: {
          push_url: pushUrl,
          push_token: pushToken,
          // HTTP push (deterministic, SSRF-safe with LAN IP) instead of the
          // websocket channel, which requires an extra subscription flow.
          push_websocket_channel: false,
        },
        // required by the HA schema — without these the update is rejected
        app_version: APP_VERSION,
        device_name: config.deviceName || os.hostname(),
        manufacturer: 'Linux Panel',
        model: os.hostname(),
        os_version: os.release(),
      });
      // FIX 30/11/2026 (Simone AI): webhook() non lancia eccezioni (ritorna null
      // su errore): il return deve riflettere l'esito REALE, altrimenti il
      // retry del chiamante non scatta mai.
      // FIX 15/12/2026 (v4.5.1): l'esito è lo stato HTTP (HA risponde 200 con
      // body vuoto), un tentativo fallito non è più loggato come "Updated" e il
      // push token non finisce nel log.
      const ok = !!(result && result.status >= 200 && result.status < 300);
      log(ok
        ? '[PushNotify] Updated push_url: ' + pushUrl
        : '[PushNotify] push_url update FAILED (' + (result ? 'HTTP ' + result.status : 'HA unreachable') + '), will retry');
      return ok;
    } catch (e) {
      log('[PushNotify] Failed to update push_url: ' + e.message);
      return false;
    }
  }
}

let haClient = null;

// ── Sensors ──
const LOG_FILE = path.join(os.homedir(), '.config', 'ha-linux-companion', 'app.log');
// app.log is rotated to app.log.1 (one previous log kept) above LOG_MAX_BYTES.
const LOG_MAX_BYTES = 10 * 1024 * 1024;
const LOG_CHECK_MS = 60 * 1000;
let logSizeCheckedAt = 0;
function rotateLogIfNeeded() {
  // Size is checked at most once a minute; log() opens the file per line, so
  // a rename never leaves a dangling handle behind.
  const now = Date.now();
  if (now - logSizeCheckedAt < LOG_CHECK_MS) return;
  logSizeCheckedAt = now;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    }
  } catch (e) { /* logging must never break the app */ }
}

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}\n`;
  rotateLogIfNeeded();
  fs.appendFileSync(LOG_FILE, line);
  console.log(line.trim());
}

function normalizeTemperature(rawValue) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) return null;
  const temp = Math.abs(parsed) > 1000 ? parsed / 1000 : parsed;
  // Ignore bogus ACPI/sensor values (for example -268.2°C).
  if (temp < -40 || temp > 125) return null;
  return temp;
}

function readThermalZoneTemperatures() {
  const thermalRoot = '/sys/class/thermal';
  try {
    return fs.readdirSync(thermalRoot)
      .filter(name => name.startsWith('thermal_zone'))
      .map(name => {
        const zonePath = path.join(thermalRoot, name);
        const typePath = path.join(zonePath, 'type');
        const tempPath = path.join(zonePath, 'temp');
        const type = fs.existsSync(typePath) ? fs.readFileSync(typePath, 'utf8').trim() : name;
        const temp = normalizeTemperature(fs.readFileSync(tempPath, 'utf8').trim());
        return { name, type, temp };
      })
      .filter(sensor => sensor.temp !== null);
  } catch (e) {
    return [];
  }
}

function thermalSensorPriority(sensor) {
  const type = (sensor.type || '').toLowerCase();
  if (type.includes('coretemp') || type.includes('x86_pkg_temp')) return 0;
  if (type.includes('k10temp') || type.includes('zenpower')) return 1;
  if (type.includes('cpu') || type.includes('soc') || type.includes('bcm')) return 2;
  if (type.includes('acpi') || type.includes('acpitz')) return 5;
  return 3;
}

async function getCpuTemperatureC() {
  const sysfsTemps = readThermalZoneTemperatures().sort((a, b) => {
    const priority = thermalSensorPriority(a) - thermalSensorPriority(b);
    if (priority !== 0) return priority;
    return b.temp - a.temp;
  });
  const bestSysfs = sysfsTemps[0];
  if (bestSysfs && thermalSensorPriority(bestSysfs) <= 2) return bestSysfs.temp;

  try {
    const cpuTemp = await si.cpuTemperature();
    const candidates = [cpuTemp.main, cpuTemp.max, ...(cpuTemp.cores || [])]
      .map(normalizeTemperature)
      .filter(temp => temp !== null);
    if (candidates.length > 0) return Math.max(...candidates);
  } catch (e) {}

  return bestSysfs ? bestSysfs.temp : null;
}

// ── Case fan (Raspberry Pi gpio-fan / pwm-gpio-fan overlay) ──
// gpio-fan (on/off): the kernel switches it at the zone's "active" trip point;
// we only move that temperature.
// pwm-fan (4 speeds): the kernel's step_wise governor ramps past the per-trip
// speed limits, so we pick the step ourselves and park its trip points at
// FAN_TEMP_MAX, where it still takes over if this app hangs or dies.
// Needs write access to trip_point_*_temp and cur_state (udev rule); no-op on
// hosts without such a fan.
const THERMAL_DIR = '/sys/class/thermal';
const FAN_ZONE = THERMAL_DIR + '/thermal_zone0';
const FAN_TEMP_MIN = 20; // effectively always on
const FAN_TEMP_MAX = 80; // never allow "off": the SoC throttles at 80-85
const FAN_TEMP_STEP = 5; // °C between two speed steps
const FAN_TEMP_HYST = 5; // °C below a step before it is left again
const readSys = f => fs.readFileSync(f, 'utf8').trim();
let fanTimer = null;

function findFan() {
  try {
    for (const dev of fs.readdirSync(THERMAL_DIR)) {
      if (!dev.startsWith('cooling_device')) continue;
      const dir = path.join(THERMAL_DIR, dev);
      const type = readSys(dir + '/type');
      if (type === 'gpio-fan' || type === 'pwm-fan') {
        return { dir, pwm: type === 'pwm-fan', max: Number(readSys(dir + '/max_state')) };
      }
    }
  } catch (e) {}
  return null;
}

// Returns the fan speed in percent, or null without a fan
function readFanSpeed() {
  const fan = findFan();
  if (!fan) return null;
  try {
    if (!fan.pwm) return readSys(fan.dir + '/cur_state') === '0' ? 0 : 100;
    for (const hw of fs.readdirSync('/sys/class/hwmon')) {
      const hwDir = path.join('/sys/class/hwmon', hw);
      if (readSys(hwDir + '/name') === 'pwmfan') return Math.round(Number(readSys(hwDir + '/pwm1')) / 2.55);
    }
  } catch (e) {}
  return null;
}

// Speed step for a temperature; `current` adds the hysteresis
function fanStepFor(temp, base, current, max) {
  let step = 0;
  for (let i = 1; i <= max; i++) {
    const on = Math.min(base + (i - 1) * FAN_TEMP_STEP, FAN_TEMP_MAX);
    if (temp >= on || (i <= current && temp > on - FAN_TEMP_HYST)) step = i;
  }
  return step;
}

// celsius: where step 1 starts (the others follow every FAN_TEMP_STEP).
// level: minimum step that always runs (0 = automatic); hotter still goes faster.
function setFan(celsius, level) {
  const base = Math.round(Number(celsius));
  const wanted = Math.round(Number(level || 0));
  if (!Number.isFinite(base) || !Number.isFinite(wanted)) {
    log('[Fan] invalid: temperature=' + celsius + ' level=' + level);
    return null;
  }
  const fan = findFan();
  if (!fan) return null;
  const temperature = Math.max(FAN_TEMP_MIN, Math.min(FAN_TEMP_MAX, base));
  const minStep = Math.max(0, Math.min(4, wanted));
  try {
    const trip = fan.pwm ? FAN_TEMP_MAX : (minStep > 0 ? FAN_TEMP_MIN : temperature);
    for (const f of fs.readdirSync(FAN_ZONE)) {
      const m = /^(trip_point_\d+)_type$/.exec(f);
      // Only "active" trips belong to the fan; never touch the "critical" one
      if (!m || readSys(`${FAN_ZONE}/${f}`) !== 'active') continue;
      // Every write makes the governor restart the fan, so skip no-ops
      const file = `${FAN_ZONE}/${m[1]}_temp`;
      if (readSys(file) !== String(trip * 1000)) fs.writeFileSync(file, String(trip * 1000));
    }
    if (fanTimer) clearInterval(fanTimer);
    fanTimer = null;
    if (fan.pwm) {
      let auto = 0;
      const regulate = () => {
        const temp = Number(readSys(FAN_ZONE + '/temp')) / 1000;
        auto = fanStepFor(temp, temperature, auto, fan.max);
        const step = Math.max(auto, Math.min(minStep, fan.max));
        const current = Number(readSys(fan.dir + '/cur_state'));
        // While the kernel's emergency cooling is active, only ever speed up
        if (step === current || (step < current && temp > FAN_TEMP_MAX - FAN_TEMP_HYST)) return;
        fs.writeFileSync(fan.dir + '/cur_state', String(step));
        log('[Fan] step ' + current + ' -> ' + step + ' at ' + temp.toFixed(1) + ' °C');
      };
      regulate();
      fanTimer = setInterval(() => {
        try { regulate(); } catch (e) {
          log('[Fan] regulation stopped: ' + e.message);
          clearInterval(fanTimer);
          fanTimer = null;
        }
      }, 3000);
    }
    log('[Fan] temperature=' + temperature + ' level=' + minStep);
    return { temperature, level: minStep };
  } catch (e) {
    log('[Fan] failed: ' + e.message + (e.code === 'EACCES'
      ? ' (no write access to the fan in sysfs: see "Case fan" in the README)' : ''));
    return null;
  }
}

async function collectSensors() {
  const sensors = [];

  // Display state (TouchSense): binary_sensor for HA automations
  try {
    sensors.push({
      unique_id: 'display_screen',
      // boolean: mobile_app binary_sensor entities treat any truthy string as ON
      state: (displayCtrl && displayCtrl.screenOff) ? false : true,
      type: 'binary_sensor',
      name: 'Display Screen',
      icon: 'mdi:monitor',
      device_class: 'power',
    });
  } catch (e) {}

  try {
    // CPU Temperature: prefer valid CPU/core sensors and ignore bogus ACPI values.
    try {
      const temp = await getCpuTemperatureC();
      if (temp !== null) {
        sensors.push({
          unique_id: 'cpu_temperature', state: temp.toFixed(1), type: 'sensor',
          name: 'CPU Temperature', icon: 'mdi:thermometer',
        });
      }
    } catch (e) {}

    const fanSpeed = readFanSpeed();
    if (fanSpeed !== null) {
      sensors.push({
        unique_id: 'fan_running', state: fanSpeed > 0, type: 'binary_sensor',
        name: 'Fan', icon: 'mdi:fan', device_class: 'running',
      });
      sensors.push({
        unique_id: 'fan_speed', state: fanSpeed, type: 'sensor',
        name: 'Fan Speed', icon: 'mdi:fan', unit_of_measurement: '%',
      });
    }

    // CPU Usage
    try {
      const cpu = await si.currentLoad();
      sensors.push({
        unique_id: 'cpu_usage', state: cpu.currentLoad.toFixed(1), type: 'sensor',
        name: 'CPU Usage', icon: 'mdi:cpu-64-bit',
      });
    } catch (e) {}

    // RAM
    try {
      const mem = await si.mem();
      sensors.push({
        unique_id: 'ram_usage', state: ((mem.used / mem.total) * 100).toFixed(1), type: 'sensor',
        name: 'RAM Usage', icon: 'mdi:memory',
      });
      sensors.push({
        unique_id: 'ram_free_mb', state: (mem.available / 1048576).toFixed(0), type: 'sensor',
        name: 'RAM Free', icon: 'mdi:memory',
      });
    } catch (e) {}

    // Disk
    try {
      const disk = await si.fsSize();
      const root = disk.find(d => d.mount === '/') || disk[0];
      if (root) {
        sensors.push({
          unique_id: 'disk_usage', state: root.use.toFixed(1), type: 'sensor',
          name: 'Disk Usage', icon: 'mdi:harddisk',
        });
      }
    } catch (e) {}

    // Uptime
    const upSec = os.uptime();
    sensors.push({
      unique_id: 'system_uptime',
      state: Math.floor(upSec / 86400) + 'd ' + Math.floor((upSec % 86400) / 3600) + 'h',
      type: 'sensor', name: 'System Uptime', icon: 'mdi:clock',
    });

    // IP
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const n of nets[name]) {
        if (n.family === 'IPv4' && !n.internal && (name.startsWith('eth') || name.startsWith('wlan') || name.startsWith('end'))) {
          sensors.push({ unique_id: 'ip_address', state: n.address, type: 'sensor', name: 'IP Address', icon: 'mdi:ip-network' });
        }
      }
    }

    // NOTE: display state sensor is pushed at the top of collectSensors (TouchSense)

    // App update status (self-updater): update_state sensor +
    // update_available binary_sensor on the companion's HA device
    try { sensors.push(...updater.statusSensors(updateStatus, APP_VERSION)); } catch (_) {}

  } catch (err) {
    log('Sensor error: ' + err.message);
  }

  return sensors;
}

let sensorUpdateCount = 0;
async function updateSensors() {
  if (!haClient || !haClient.webhookId) { log('[Sensors] updateSensors skipped: no client'); return; }
  try {
    const sensors = await collectSensors();
    if (sensors.length > 0) {
      await haClient.updateSensors(sensors);
      log('[Sensors] ' + sensors.length + ' updated: ' + sensors.map(s => s.unique_id + '=' + s.state).join(', '));
    }
    // device_tracker: push fixed panel location every ~5 minutes
    sensorUpdateCount++;
    if (config && config.panelLat !== undefined && config.panelLon !== undefined && sensorUpdateCount % 5 === 1) {
      await haClient.webhook('update_location', {
        gps: [Number(config.panelLat), Number(config.panelLon)],
        gps_accuracy: 0, battery: 100,
      });
      log('[Location] panel position pushed');
    }
  } catch (err) {
    log('[Sensors] Error: ' + err.message);
  }
}

async function startSensorUpdates() {
  if (sensorInterval) clearInterval(sensorInterval);
  log('[Sensors] Starting updates, webhookId: ' + (haClient ? haClient.webhookId : 'null'));

  const update = async () => { await updateSensors(); };

  await update();
  sensorInterval = setInterval(update, 60000);
}

function stopSensorUpdates() {
  if (sensorInterval) {
    clearInterval(sensorInterval);
    sensorInterval = null;
  }
}

// ── App update status → Home Assistant ────────────────────────────────
// updateStatus feeds two entities (updater.statusSensors): the sensor
// update_state and the binary_sensor update_available. Every change is
// pushed at once (debounced), in addition to the 60 s sensor cycle.
function setUpdateStatus(patch) {
  Object.assign(updateStatus, patch);
  scheduleUpdateStatePush();
}

function scheduleUpdateStatePush() {
  if (updateStatePushTimer) clearTimeout(updateStatePushTimer);
  updateStatePushTimer = setTimeout(() => {
    updateStatePushTimer = null;
    if (haClient && haClient.webhookId) updateSensors().catch(() => {});
  }, 400);
}

// One line on the panel, same toast as the post-update confirmation.
function showPanelToast(message, priority) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const js = "try{window.__haToast&&window.__haToast.show({title:'HA Companion',message:" + JSON.stringify(String(message)) + ",priority:" + JSON.stringify(priority || 'default') + ",duration:8000})}catch(e){}; true";
      mainWindow.webContents.executeJavaScript(js).catch(() => {});
    }
  } catch (_) {}
}

// Check the latest GitHub tag and refresh the update entities in HA.
// Returns { latest, error } so callers (the ⚙ menu) can reuse the result.
async function checkForUpdates(source) {
  try {
    const l = await updater.fetchLatestStable();
    if (!l || !l.tag) throw new Error('no tag in GitHub response');
    const next = updater.statusAfterCheck(updateStatus, APP_VERSION, l);
    updateStatus.latest = next.latest;
    updateStatus.lastCheck = next.lastCheck;
    updateStatus.error = null;
    updateStatus.source = source;
    updateStatus.state = next.state;
    if (updateStatus.state === 'available') {
      log('[Updater] UPDATE AVAILABLE: ' + l.tag + ' (current v' + APP_VERSION + ') — gear menu → Aggiornamenti, or HA command_app_update');
    } else if (updateStatus.state === 'restart_required') {
      log('[Updater] update applied, waiting for the panel to be restarted (latest ' + l.tag + ', running v' + APP_VERSION + ')');
    } else {
      log('[Updater] up to date (v' + APP_VERSION + ')');
    }
    scheduleUpdateStatePush();
    return { latest: l, error: null };
  } catch (e) {
    // A failed check (GitHub unreachable) keeps the last known state.
    log('[Updater] check failed: ' + e.message);
    updateStatus.error = 'check failed: ' + e.message;
    updateStatus.source = source;
    scheduleUpdateStatePush();
    return { latest: null, error: e.message };
  }
}

function scheduleUpdateChecks() {
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  const hours = parseInt(config && config.updateCheckHours !== undefined ? config.updateCheckHours : 6, 10);
  if (!(hours > 0)) { log('[Updater] periodic check disabled (updateCheckHours=' + hours + ')'); return; }
  updateCheckTimer = setInterval(() => { checkForUpdates('schedule'); }, hours * 3600 * 1000);
  log('[Updater] periodic check every ' + hours + ' h');
}

// Download + install an update and restart. Shared by the ⚙ menu (IPC
// apply-update) and by the HA command command_app_update.
async function performUpdate(tag, source) {
  if (updateStatus.busy) return { error: 'update already in progress', current: APP_VERSION };
  try {
    updateStatus.busy = true;
    updateStatus.source = source;
    updateStatus.error = null;
    updateStatus.startedAt = new Date().toISOString();
    const target = tag || ((await updater.fetchLatestStable()) || {}).tag;
    if (!target) throw new Error('no tag available');
    const info = updater.tagInfo(target);
    updateStatus.latest = info;
    updateStatus.lastCheck = updateStatus.startedAt;
    if (!updater.isNewer(target, APP_VERSION)) {
      updateStatus.busy = false;
      updateStatus.startedAt = null;
      setUpdateStatus({ state: 'up_to_date' });
      log('[Updater] already up to date (v' + APP_VERSION + ')');
      return { error: 'already up to date', current: APP_VERSION };
    }
    log('[Updater] applying ' + target + ' (' + source + ')');
    setUpdateStatus({ state: 'downloading' });
    showPanelToast('⬇ Aggiornamento a ' + info.tag + ' in corso…');
    const result = await updater.applyUpdate(target, undefined, log, (stage) => {
      setUpdateStatus({ state: stage });
    });
    // Remember the update for the post-restart confirmation toast
    try {
      fs.writeFileSync(path.join(CONFIG_DIR, 'update-applied.json'), JSON.stringify({ tag: target, at: Date.now() }));
    } catch (_) {}
    // Restart strategy:
    // - cage kiosk (COMPANION_KIOSK=1): app.relaunch would die with the
    //   compositor — tell the owner to restart the panel manually
    // - systemd service (INVOCATION_ID set): exit(1), Restart=on-failure
    //   brings the unit back. app.relaunch children get killed by the cgroup
    //   cleanup when the main exits, and exit(0) is not a failure — the panel
    //   stayed dead after the update (verified on Renato 16/11)
    // - standalone run: relaunch ourselves
    const restart = updater.restartMode();
    updateStatus.busy = false;
    setUpdateStatus({ state: restart === 'manual' ? 'restart_required' : 'restarting' });
    if (haClient && haClient.webhookId) updateSensors().catch(() => {});
    if (restart === 'manual') {
      showPanelToast('✓ Aggiornato a ' + info.tag + ' — riavvia il pannello', 'success');
    } else if (restart === 'systemd') {
      log('[Updater] exiting for systemd restart in 1.2s');
      setTimeout(() => { app.exit(1); }, 1200);
    } else {
      log('[Updater] relaunch in 1.2s');
      setTimeout(() => { app.relaunch(); app.exit(0); }, 1200);
    }
    result.restart = restart;
    return result;
  } catch (e) {
    log('[Updater] failed: ' + e.message);
    updateStatus.busy = false;
    updateStatus.startedAt = null;
    setUpdateStatus({ state: 'error', error: e.message });
    showPanelToast('✕ Aggiornamento non riuscito: ' + e.message, 'high');
    return { error: e.message };
  }
}

// ── Window Management ──
function createMainWindow() {
  const { width: screenWidth, height: screenHeight } = screen.getPrimaryDisplay().workAreaSize;

  mainWindow = new BrowserWindow({
    width: config.windowWidth || screenWidth,
    height: config.windowHeight || screenHeight,
    fullscreen: config.fullscreen !== false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
    show: false, // Show when ready
  });

  // renderer console → app.log (JS errors visibility on panels)
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) log('[Renderer] ' + String(message).slice(0, 300));
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (config.fullscreen !== false) {
      mainWindow.setFullScreen(true);
    }
  });

  // Load the app UI
  loadAppView();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function loadAppView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const token = auth.getAccessToken();
  if (config.url && token) {
    // Connected — load HA dashboard
    loadDashboard();
  } else {
    // Not connected — show login
    loadLoginView();
  }
}

function loadLoginView() {
  mainWindow.loadFile(path.join(__dirname, 'views', 'login.html'));
}

let dashboardLoaded = false;
let authInjected = false;
let authRetryCount = 0;
const MAX_AUTH_RETRIES = 2;

function loadDashboard() {
  // Always reload config to get latest token after refresh
  config = loadConfig();
  if (!config.url) return;

  const haUrl = config.url.replace(/\/+$/, '');
  // Clear any pending reconnect and stale socket
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (haWs) { safeCloseWs(haWs); haWs = null; }

  // NOTE: do NOT set wsConnecting here — connectNotifications owns that guard.
  // Setting it prematurely left it stuck=true forever and the push channel
  // never subscribed (notifications/commands silently dead since the
  // 'WS reconnect storm' fix).
  const token = auth.getAccessToken() || config.token;
  dashboardLoaded = false;
  authInjected = false;

  mainWindow.loadURL(haUrl, {
    userAgent: 'HA-Linux-Companion/' + APP_VERSION + ' (Linux; ' + os.hostname() + ')',
  });

  // Detect when WebView lands on HA login page after disconnect/restart
  mainWindow.webContents.removeAllListeners('did-navigate');
  mainWindow.webContents.on('did-navigate', (event, url) => {
    if (url.includes('/auth/authorize') || url.includes('/auth/login') || url.includes('/auth/token')) {
      authRetryCount++;
      log(`[WebView] HA login redirect detected (attempt ${authRetryCount}/${MAX_AUTH_RETRIES})`);
      if (authRetryCount > MAX_AUTH_RETRIES) {
        log('[WebView] Token appears invalid/revoked — showing login view instead of looping');
        authRetryCount = 0;
        loadLoginView();
        return;
      }
      setTimeout(() => loadDashboard(), 2000);
    } else {
      authRetryCount = 0;
    }
  });

  // Cold-boot gap: if HA (especially local docker HA) is still starting when
  // the panel loads, the navigation itself fails and no usable page ever
  // reaches did-finish-load — retry until HA answers (kiosk self-healing).
  mainWindow.webContents.removeAllListeners('did-fail-load');
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ERR_ABORTED: navigation superseded
    log('[Dashboard] load failed (' + errorCode + ' ' + errorDescription + ') — retrying in 10s');
    authInjected = false;
    setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) loadDashboard(); }, 10000);
  });

  mainWindow.webContents.removeAllListeners('did-finish-load');
  mainWindow.webContents.on('did-finish-load', () => {
    if (authInjected) return;
    authInjected = true;

    const token = auth.getAccessToken() || config.token;
    // Use the token's real expiry: with a fixed 24h the page considers a
    // long-lived token expired after a day and can no longer reconnect.
    const expires = Math.max(config.tokenExpires || 0, Date.now() + 86400000);
    const injectCode = [
      '(function() {',
      '  var tokens = {',
      '    hassUrl: "' + haUrl + '",',
      '    clientId: null,',
      '    expires: ' + expires + ',',
      '    refresh_token: false,',
      '    access_token: "' + token + '",',
      '    expires_in: 86400,',
      '    token_type: "Bearer"',
      '  };',
      '  localStorage.setItem("hassTokens", JSON.stringify(tokens));',
      '  return true;',
      '})()'
    ].join('\n');

    mainWindow.webContents.executeJavaScript(injectCode).then(() => {
      dashboardLoaded = false;
      mainWindow.webContents.on('did-finish-load', function onLoad() {
        if (dashboardLoaded) return;
        dashboardLoaded = true;
        mainWindow.webContents.insertCSS(
          // Base: hide sidebar on kiosk panels
          'ha-sidebar { display: none !important; } ' +
          'hui-root { --sidebar-width: 0px !important; }'
        );
        // insertCSS can't reach ha-sidebar inside HA's shadow DOM, so the
        // rule above has no effect. With config.hideSidebar, use HA's own
        // "always hide sidebar" mode instead (persisted in localStorage;
        // the header's menu button still opens it).
        if (config.hideSidebar === true) {
          mainWindow.webContents.executeJavaScript(
            '(function(){var n=0,t=setInterval(function(){var ha=document.querySelector("home-assistant");' +
            'if(ha&&ha.hass){clearInterval(t);ha.dispatchEvent(new CustomEvent("hass-dock-sidebar",' +
            '{detail:{dock:"always_hidden"},bubbles:true,composed:true}));}else if(++n>60)clearInterval(t);},500);})()'
          ).catch(function() {});
        }

        // Responsive compact layout for small panels (e.g. 7" 800x480).
        // webContents.insertCSS does NOT pierce HA shadow DOM, so we inject a
        // <style> into every shadow root under home-assistant via JS, and
        // keep re-injecting on SPA navigations (MutationObserver + interval).
        // Media query on real viewport width -> zero impact on larger panels (10").
        // Single-column sections + per-section card grid: cards get full width.
        const compactCSS = [
          '(function() {',
          '  if (window.__haCompactTimer) return true;',
          '  var CSS = "@media (max-width: 900px){" +',
          '    "hui-sections-view{--column-min-width:780px!important;overflow-x:auto!important;}" +',
          '    ".wrapper{max-width:100%!important;}" +',
          '    ".container{grid-template-columns:1fr!important;}" +',
          '    ".content{grid-template-columns:1fr!important;}" +',
          '    ".section{grid-column:auto!important;}" +',
          '    "}";',
          '  // Host-specific compact rules: injected only inside the matching shadow root.',
          '  // Makes the climate more-info dialog fit small panels (7\\" 800x480):',
          '  // smaller temp dial (size class sm), tighter margins, no wrapper padding.',
          '  var HOST_CSS = {',
          '    "ha-state-control-climate-temperature": ":host{width:176px!important;}",',
          '    "more-info-climate": "@media (max-width:900px){:host .current{margin-bottom:2px!important;}" +',
          '      ":host .controls{margin-bottom:2px!important;}" +',
          '      ":host ha-more-info-control-select-container{margin:0!important;}}",',
          '    "ha-adaptive-dialog": "@media (max-width:900px){:host .content-wrapper{padding-top:0!important;padding-bottom:0!important;}}",',
          '    "ha-more-info-info": "@media (max-width:900px){:host .container{padding:0 8px 0 8px!important;margin:0!important;}}"',
          '  };',
          '  function injectInto(root) {',
          '    if (!root || !root.querySelector || root.querySelector("style[data-ha-compact]")) return;',
          '    var host = root.host ? root.host.localName : null;',
          '    var css = CSS;',
          '    if (host && HOST_CSS[host]) css += HOST_CSS[host];',
          '    if (css === CSS && !root.host) css = CSS; // document root: global only',
          '    try {',
          '      var s = document.createElement("style");',
          '      s.setAttribute("data-ha-compact", "1");',
          '      s.textContent = css;',
          '      root.appendChild(s);',
          '    } catch (e) {}',
          '  }',
          '  function scan() {',
          '    injectInto(document.head || document.documentElement);',
          '    var ha = document.querySelector("home-assistant");',
          '    if (!ha) return;',
          '    var walk = function(el) {',
          '      var sr = el.shadowRoot;',
          '      if (!sr) return;',
          '      injectInto(sr);',
          '      var all = sr.querySelectorAll("*");',
          '      for (var i = 0; i < all.length; i++) walk(all[i]);',
          '    };',
          '    walk(ha);',
          '  }',
          '  window.__haCompactTimer = setInterval(scan, 1500);',
          '  scan();',
          '  return true;',
          '})()'
        ].join('\n');
        // ── Layout modes for small panels ──
        // config.layoutMode: auto (default) | zoom | mobile | compact | off
        //   auto    -> zoom when the panel is <= 900px wide, off otherwise
        //   zoom    -> scale the whole HA UI (layoutZoom, default 0.625) so an
        //              800x480 panel renders the same layout as a 1280x800 one
        //   mobile  -> zoom so the logical width falls under HA's mobile
        //              breakpoint (~768px): masonry single-column layout
        //   compact -> legacy v3.0.2 single-column CSS injection (scroll-x)
        //   off     -> no adaptation (native desktop layout)
        const panelWidth = screen.getPrimaryDisplay().workAreaSize.width;
        let layoutMode = String(config.layoutMode || 'auto').toLowerCase();
        if (layoutMode === 'auto') layoutMode = panelWidth <= 900 ? 'zoom' : 'off';
        const applyLayoutZoom = function() {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          let z = 0;
          if (layoutMode === 'zoom') {
            const cfgZoom = Number(config.layoutZoom);
            z = cfgZoom > 0 && cfgZoom <= 3 ? cfgZoom : 0.625;
          } else if (layoutMode === 'mobile') {
            z = Math.min(panelWidth / 760, 3);
          }
          if (z > 0) {
            try { mainWindow.webContents.setZoomFactor(z); } catch (e) {}
          }
        };
        // Re-run on every full page load (SPA navigations keep the zoom factor;
        // full reloads re-trigger did-finish-load and re-apply).
        mainWindow.webContents.on('did-finish-load', function() {
          if (layoutMode === 'compact') {
            mainWindow.webContents.executeJavaScript(compactCSS).catch(function() {});
          }
          applyLayoutZoom();
        });
        if (layoutMode === 'compact') {
          mainWindow.webContents.executeJavaScript(compactCSS).catch(function() {});
        }
        applyLayoutZoom();

        // Inject i18n (must run before overlay)
        try {
          const localesDir = path.join(__dirname, 'locales');
          const supportedLangs = ['it', 'en', 'de'];
          const locales = {};
          for (const lang of supportedLangs) {
            const filePath = path.join(localesDir, lang, 'translation.json');
            locales[lang] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          }
          const i18nCode = [
            '(function() {',
            '  var LOCALES = ' + JSON.stringify(locales) + ';',
            '  var currentLang = localStorage.getItem("ha_lang") || "it";',
            '  function t(key, params) {',
            '    var langData = LOCALES[currentLang] || LOCALES["it"] || {};',
            '    var text = langData[key] || key;',
            '    for (var k in params) { text = text.replace("{{" + k + "}}", params[k]); }',
            '    return text;',
            '  }',
            '  window.__haLocales = LOCALES;',
            '  window.__haT = t;',
            '})();'
          ].join('\n');
          mainWindow.webContents.executeJavaScript(i18nCode).then(() => {
            log('[i18n] i18n injected successfully');

            // Inject settings overlay (must run AFTER i18n)
            try {
              const overlayCode = fs.readFileSync(path.join(__dirname, 'views', 'overlay.js'), 'utf8');
              mainWindow.webContents.executeJavaScript(overlayCode).then(() => {
                log('[Overlay] Injected successfully');
              }).catch(e => {
                log('[Overlay] Error injecting: ' + e.message);
              });
            } catch (e) {
              log('[Overlay] Error injecting: ' + e.message);
            }
          }).catch(e => {
            log('[i18n] Error injecting: ' + e.message);
            // Even if i18n fails, inject overlay
            try {
              const overlayCode = fs.readFileSync(path.join(__dirname, 'views', 'overlay.js'), 'utf8');
              mainWindow.webContents.executeJavaScript(overlayCode).then(() => {
                log('[Overlay] Injected successfully');
              }).catch(e2 => {
                log('[Overlay] Error injecting: ' + e2.message);
              });
            } catch (e2) {
              log('[Overlay] Error injecting: ' + e2.message);
            }
          });
        } catch (e) {
          log('[i18n] Error loading locales: ' + e.message);
        }

        // Inject toast notification overlay
        try {
          const toastCss = fs.readFileSync(path.join(__dirname, 'views', 'toast.css'), 'utf8');
          let toastJs = fs.readFileSync(path.join(__dirname, 'views', 'toast.js'), 'utf8');
          toastJs = toastJs.replace('{{TOAST_CSS}}', JSON.stringify(toastCss).slice(1, -1));
          mainWindow.webContents.executeJavaScript(toastJs);
          log('[Toast] Overlay injected');
        } catch (e) {
          log('[Toast] Error injecting: ' + e.message);
        }

        if (haClient) startSensorUpdates();
        connectNotifications();
        startOverlayWatchdog();

        // Post-update confirmation toast: update-applied.json is written by
        // the updater right before the restart — show once, then drop it.
        try {
          const updFile = path.join(CONFIG_DIR, 'update-applied.json');
          if (fs.existsSync(updFile)) {
            const upd = JSON.parse(fs.readFileSync(updFile, 'utf8'));
            fs.unlinkSync(updFile);
            if (upd && upd.at && (Date.now() - upd.at) < 5 * 60000) {
              const toastMsg = "\u2713 Aggiornato a " + String(upd.tag);
              mainWindow.webContents.executeJavaScript(
                "try{window.__haToast&&window.__haToast.show({title:'HA Companion',message:'" + toastMsg + "',priority:'success',duration:8000})}catch(e){}; true"
              ).catch(() => {});
              log('[Updater] confirmed update ' + upd.tag + ' on screen');
            }
          }
        } catch (_) {}

        // One-shot silent update check at startup: one log line tells remote
        // monitoring whether this panel is current or behind, and refreshes
        // the update entities in HA. Then a periodic check (updateCheckHours).
        if (!global.__updateChecked) {
          global.__updateChecked = true;
          setTimeout(() => { checkForUpdates('boot'); }, 15000);
          scheduleUpdateChecks();
        }
      });
      mainWindow.webContents.reload();
    }).catch((err) => {
      // The whole post-load chain (tokens → CSS → i18n → overlay → WS) hangs
      // off this promise. If the first load landed on an error page (e.g.
      // local HA still booting) executeJavaScript rejects: previously an
      // unhandled rejection left the companion layer dead forever.
      log('[Dashboard] injection chain failed: ' + ((err && err.message) || err) + ' — retrying in 10s');
      authInjected = false;
      dashboardLoaded = false;
      setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) loadDashboard(); }, 10000);
    });
  });
}

// ── Utility: get local LAN IP ──
function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name]) {
      if (n.family === 'IPv4' && !n.internal && !/^(docker|veth|br-|wg|zt|tun|tap|virbr|vmnet)/.test(name)) {
        return n.address; // any real interface: eth*/enp*/wlan*/wlp*/end* ...
      }
    }
  }
  return '127.0.0.1';
}

function getMacAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name]) {
      if (n.family === 'IPv4' && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00') {
        return n.mac;
      }
    }
  }
  return null;
}

// ── Push Notification Server ──
// HA creates notify.mobile_app_<device> ONLY if push_url is provided during registration.
// We run a tiny HTTP server that receives push notifications from HA
// and displays them as native notifications + overlay popups.
let pushServer = null;
let pushPort = 0;
let pushToken = crypto.randomBytes(16).toString('hex');

function startPushServer() {
  if (pushServer) return; // already running

  pushServer = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);

        // Push token is REQUIRED: the server listens on 0.0.0.0 and can run
        // commands (reboot, shutdown, ...). HA always sends it in the push
        // body (mobile_app notify → registration app_data.push_token), so a
        // missing or wrong token means the sender is not our HA instance —
        // e.g. HA still holds the previous boot's token until updatePushUrl
        // succeeds. Nothing is executed in that case.
        if (data.push_token !== pushToken) {
          log('[PushNotify] Rejected (missing or invalid push_token)');
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid push token' }));
          return;
        }

        const title = data.title || 'Home Assistant';
        const message = data.message || '';
        log('[PushNotify] Received: ' + title + ': ' + message);

        // Check if it's a command
        // HA's mobile_app push puts the command parameters (navigate,
        // brightness, dnd, ...) under the nested `data` key, like the
        // websocket path passes ev.data. Merge them so both paths work.
        if (handleNotificationCommand(message, { ...data, ...(data.data || {}) })) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'command_executed' }));
          return;
        }

        showNotification(title, message, {
          priority: data.priority || 'default',
          sound: data.push_sound || 'default',
          icon: data.icon,
          actions: data.actions,
          channel: data.channel,
          channelName: data.channel_name,
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        log('[PushNotify] Parse error: ' + e.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
      }
    });
  });

  // Listen on a random available port
  pushServer.listen(0, '0.0.0.0', () => {
    pushPort = pushServer.address().port;
    log('[PushNotify] Server listening on 0.0.0.0:' + pushPort);
  });

  pushServer.on('error', (err) => {
    log('[PushNotify] Server error: ' + err.message);
  });
}

function stopPushServer() {
  if (pushServer) {
    pushServer.close();
    pushServer = null;
    pushPort = 0;
  }
}

// ── Notifications via WebSocket ──
let haWs = null;
let wsReconnectTimer = null;

let wsConnecting = false;
let wsConnectTimer = null;

// ws emits an 'error' ("WebSocket was closed before the connection was
// established") when closed/terminated while still CONNECTING. After
// removeAllListeners() no error sink is left, so that error became an
// uncaught exception in the main process → Electron crash dialog on the
// panels (16/11, both Raspi5 and Raspi4 while HA casa was down). Always
// re-attach a no-op error sink before closing.
function safeCloseWs(ws) {
  if (!ws) return;
  try { ws.removeAllListeners(); } catch (_) {}
  try { ws.on('error', () => {}); } catch (_) {}
  try { ws.close(); } catch (_) { try { ws.terminate(); } catch (_) {} }
}

function cleanupWs() {
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (haWs) { safeCloseWs(haWs); haWs = null; }
  wsConnecting = false;
}

// Kiosk safety net: never die on an uncaught exception/rejection — log it,
// reset the WS state and keep the panel alive (a wall panel must not sit
// on a crash dialog while HA is restarting).
process.on('uncaughtException', (err) => {
  try { log('[MAIN] Uncaught exception: ' + ((err && err.stack) || err)); } catch (_) {}
  try { safeCloseWs(haWs); } catch (_) {}
  haWs = null;
  wsConnecting = false;
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  wsReconnectTimer = setTimeout(connectNotifications, 10000);
  if (wsReconnectTimer.unref) wsReconnectTimer.unref();
});
process.on('unhandledRejection', (reason) => {
  try { log('[MAIN] Unhandled rejection: ' + ((reason && reason.stack) || reason)); } catch (_) {}
});
function connectNotifications() {
  // Guard: prevent parallel connections
  if (wsConnecting) return;

  // Always reload config to pick up refreshed tokens
  config = loadConfig();
  const accessToken = auth.getAccessToken() || config.token;
  if (!config.url || !accessToken) { log('[WS] skip: missing url/token'); return; }

  const haUrl = config.url.replace(/\/+$/, '');
  // Clear any pending reconnect and stale socket
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (haWs) { safeCloseWs(haWs); haWs = null; }

  wsConnecting = true;
  const wsUrl = haUrl.replace(/^http/, 'ws') + '/api/websocket';

  log('[WS] Connecting to ' + wsUrl);

  const WebSocket = require('ws');

  try {
    haWs = new WebSocket(wsUrl, { rejectUnauthorized: false });
    // Hard connect timeout: a socket that never opens/closes/errors must not
    // leave wsConnecting=true forever (blocks every future reconnect).
    if (wsConnectTimer) clearTimeout(wsConnectTimer);
    wsConnectTimer = setTimeout(() => {
      if (wsConnecting) {
        log('[WS] connect timeout — forcing reset');
        wsConnecting = false;
        safeCloseWs(haWs);
        haWs = null;
        if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
        wsReconnectTimer = setTimeout(connectNotifications, 10000);
        if (wsReconnectTimer.unref) wsReconnectTimer.unref();
      }
    }, 10000);
    if (wsConnectTimer.unref) wsConnectTimer.unref();
  } catch (e) {
    log('[WS] Error: ' + e.message);
    wsConnecting = false;
    return;
  }

  haWs.on('open', () => {
    wsConnecting = false;
    if (wsConnectTimer) { clearTimeout(wsConnectTimer); wsConnectTimer = null; }
    // Auth
    haWs.send(JSON.stringify({ type: 'auth', access_token: accessToken }));
    log('[WS] Connected');
  });

  haWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.type === 'auth_ok') {
        // Subscribe to HA events
        haWs.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'persistent_notifications_updated' }));

        // NOTE: push notifications arrive via HTTP POST to our push_url
        // (mobile_app _send_message) — the websocket push channel requires a
        // rate-limit protocol we don't implement, so we do NOT subscribe it.
        // The websocket is kept for presence/state_changed subscriptions.

        // Subscribe to state_changed for display presence wake (TouchSense)
        if (config.presenceEntity) {
          haWs.send(JSON.stringify({ id: 4, type: 'subscribe_events', event_type: 'state_changed' }));
          log('[WS] Subscribed to state_changed for presence: ' + config.presenceEntity);
        }

        log('[WS] Authenticated');
      }

      if (msg.type === 'event' && msg.event) {
        const ev = msg.event;

        // Display presence wake (TouchSense): route state_changed to display controller
        if (ev.event_type === 'state_changed' && ev.data && ev.data.entity_id && displayCtrl) {
          try { displayCtrl.setPresence(ev.data.entity_id, (ev.data.new_state || {}).state); } catch (_) {}
        }

        // Mobile app push notification from HA (standard push channel)
        if (ev.message !== undefined || ev.title !== undefined) {
          // Check if it's a command
          if (handleNotificationCommand(ev.message, ev.data)) {
            // Command executed, confirm and skip toast
            if (ev.hass_confirm_id) {
              haWs.send(JSON.stringify({
                id: 3, type: 'mobile_app/push_notification_confirm',
                webhook_id: config.webhookId, confirm_id: ev.hass_confirm_id,
              }));
            }
            return;
          }
          showNotification(ev.title || 'Home Assistant', ev.message || '', {
            priority: ev.data?.priority || 'default',
            sound: ev.data?.push_sound || 'default',
            icon: ev.data?.icon,
            actions: ev.data?.actions,
            channel: ev.data?.channel,
            channelName: ev.data?.channel_name,
          });
          // Confirm receipt
          if (ev.hass_confirm_id) {
            haWs.send(JSON.stringify({
              id: 3, type: 'mobile_app/push_notification_confirm',
              webhook_id: config.webhookId, confirm_id: ev.hass_confirm_id,
            }));
          }
          return;
        }

        // Persistent notifications
        if (ev.event_type === 'persistent_notifications_updated') {
          const notifs = ev.data || {};
          for (const [id, n] of Object.entries(notifs)) {
            if (n.title || n.message) {
              showNotification(n.title || 'Home Assistant', n.message || '');
            }
          }
        }
      }
    } catch (e) {
      // ignore parse errors
    }
  });

  haWs.on('close', () => {
    haWs = null;
    wsConnecting = false;
    log('[WS] Disconnected, reconnecting in 10s');
    if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(connectNotifications, 10000);
  });

  haWs.on('error', (err) => {
    log('[WS] Error: ' + err.message);
    wsConnecting = false;
    if (wsConnectTimer) { clearTimeout(wsConnectTimer); wsConnectTimer = null; }
    safeCloseWs(haWs);
    haWs = null;
    // ALWAYS re-arm the reconnect: a socket error must never leave the
    // connection loop stalled (verified stall: 40 min after ECONNREFUSED)
    if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(connectNotifications, 10000);
    if (wsReconnectTimer.unref) wsReconnectTimer.unref();
  });
}

// ── HA Connection Monitor ──
// When HA restarts, the companion loses WebSocket and gets an error page.
// This monitor pings HA periodically when disconnected and auto-reloads when back.
let haConnected = true;
let healthCheckInterval = null;
const HEALTH_CHECK_INTERVAL = 10000; // 10s when disconnected
const HEALTH_CHECK_OK_INTERVAL = 60000; // 60s when connected

function haIsReachable() {
  return new Promise((resolve) => {
    if (!config || !config.url) { resolve(false); return; }
    const parsed = new URL(config.url.replace(/\/+$/, ''));
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: '/api/',
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + (auth.getAccessToken() || config.token || '') },
      rejectUnauthorized: false,
      timeout: 5000,
    }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function startHealthCheck() {
  if (healthCheckInterval) clearInterval(healthCheckInterval);
  healthCheckInterval = setInterval(healthCheckTick, haConnected ? HEALTH_CHECK_OK_INTERVAL : HEALTH_CHECK_INTERVAL);
  log('[Health] Monitor started (interval: ' + (haConnected ? '60s' : '10s') + ')');
}

// After an outage, wait for the loaded HA page to reconnect by itself. A full
// reload restarts the whole panel (slideshow, scroll position, cameras), so a
// single missed ping must not trigger one. An error page, the login page or a
// frontend that stays disconnected still gets reloaded.
const DASHBOARD_RECOVERY_TIMEOUT = 45000;
let dashboardRecovering = false;

async function recoverDashboard() {
  if (dashboardRecovering) return;
  dashboardRecovering = true;
  // The ping exposes half-open sockets the page still believes are connected
  const probe = `(async () => {
    const el = document.querySelector('home-assistant');
    const conn = el && el.hass && el.hass.connection;
    if (!conn) return 'nopage';
    if (!conn.connected) return 'waiting';
    const ok = await Promise.race([
      conn.ping().then(() => true, () => false),
      new Promise((res) => setTimeout(() => res(false), 5000)),
    ]);
    if (ok) return 'ok';
    conn.reconnect(true);
    return 'waiting';
  })()`;
  try {
    const deadline = Date.now() + DASHBOARD_RECOVERY_TIMEOUT;
    let state = 'waiting';
    while (Date.now() < deadline) {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      state = await Promise.race([
        mainWindow.webContents.executeJavaScript(probe, true).catch(() => 'nopage'),
        new Promise((res) => setTimeout(() => res('hung'), 10000)),
      ]);
      if (state === 'ok') {
        log('[Health] Dashboard reconnected without reload');
        return;
      }
      await new Promise((res) => setTimeout(res, 3000));
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    log('[Health] Dashboard did not reconnect (' + state + '), reloading');
    loadDashboard();
  } finally {
    dashboardRecovering = false;
  }
}

async function healthCheckTick() {
  const reachable = await haIsReachable();
  if (reachable && !haConnected) {
    log('[Health] HA is back online, reconnecting...');
    haConnected = true;
    
    // Refresh token if needed
    try {
      const inst = auth.getAuthInstance();
      if (inst && typeof inst.refreshAccessToken === 'function') {
        const cfg = loadConfig();
        const expires = cfg.tokenExpires || 0;
        if (expires && Date.now() > expires - 60000) {
          await inst.refreshAccessToken();
          config = loadConfig();
          log('[Health] Token refreshed after HA restart');
        }
      }
    } catch (e) {
      log('[Health] Token refresh failed: ' + e.message);
    }
    
    // Re-create HA client with fresh token
    const token = auth.getAccessToken() || config.token;
    if (token && config.url) {
      haClient = new HAClient(config.url, token);
      if (config.deviceId) haClient.deviceId = config.deviceId;
      if (config.webhookId) haClient.webhookId = config.webhookId;
      startSensorUpdates();
    }
    
    // HA's frontend reconnects on its own; reload only if it can't
    recoverDashboard();
    
    // Reconnect WebSocket notifications
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    connectNotifications();
    
    // Switch to slow health check
    clearInterval(healthCheckInterval);
    healthCheckInterval = setInterval(healthCheckTick, HEALTH_CHECK_OK_INTERVAL);
    
  } else if (!reachable && haConnected) {
    log('[Health] HA went offline');
    haConnected = false;
    stopSensorUpdates();
    // Switch to fast health check
    clearInterval(healthCheckInterval);
    healthCheckInterval = setInterval(healthCheckTick, HEALTH_CHECK_INTERVAL);
  }
}

function stopHealthCheck() {
  if (healthCheckInterval) { clearInterval(healthCheckInterval); healthCheckInterval = null; }
}

// ── Notification System ──
// Complete notification system with audio, themes, and rich content.
// Falls back gracefully when system notification daemon is unavailable.

const NOTIFICATION_THEMES = {
  default:  { accent: '#0A84FF', icon: '🔔', sound: 'default' },
  success:  { accent: '#30D158', icon: '✅', sound: 'success' },
  warning:  { accent: '#FFD60A', icon: '⚠️', sound: 'warning' },
  error:    { accent: '#FF453A', icon: '❌', sound: 'error' },
  info:     { accent: '#64D2FF', icon: 'ℹ️', sound: 'default' },
};

// ── Audio Fallback Chain ──
// Detects audio backend at startup, falls back gracefully
let audioBackend = 'unknown'; // 'pipewire' | 'pulseaudio' | 'alsa' | 'alsa-dmix' | 'none'
let alsaDefaultDevice = null;

function detectAudioBackend() {
  try {
    // 1. Check PipeWire
    if (runShell('pgrep -x pipewire') !== '') {
      audioBackend = 'pipewire';
      log('[Audio] Backend: PipeWire');
      return;
    }
    // 2. Check PulseAudio
    if (runShell('pgrep -x pulseaudio') !== '') {
      audioBackend = 'pulseaudio';
      log('[Audio] Backend: PulseAudio');
      return;
    }
    // 3. Check ALSA
    if (runShell('aplay -l 2>/dev/null | grep -q card && echo yes') === 'yes') {
      audioBackend = 'alsa';
      log('[Audio] Backend: ALSA (direct only — may conflict with other apps)');
      return;
    }
    audioBackend = 'none';
    log('[Audio] Backend: No audio device found');
  } catch (e) {
    log('[Audio] Detection failed: ' + e.message);
    audioBackend = 'unknown';
  }
}

// Generate a notification WAV file in-memory (for aplay fallback)
function generateWav(freq, durationMs) {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationMs / 1000);
  const dataSize = numSamples * 2; // 16-bit mono
  const buf = Buffer.alloc(44 + dataSize);

  // WAV header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);      // PCM
  buf.writeUInt16LE(1, 20);        // PCM format
  buf.writeUInt16LE(1, 22);        // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);        // block align
  buf.writeUInt16LE(16, 34);       // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.max(0, 1 - t / (durationMs / 1000));
    const val = Math.floor(Math.sin(2 * Math.PI * freq * t) * envelope * 32000);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), 44 + i * 2);
  }
  return buf;
}

// Sound presets: freq array for multi-tone
const SOUND_PRESETS = {
  default: [{ f: 880, d: 150 }, { f: 660, d: 150 }],
  success: [{ f: 523, d: 100 }, { f: 659, d: 100 }, { f: 784, d: 200 }],
  warning: [{ f: 600, d: 120 }, { f: 400, d: 120 }, { f: 600, d: 150 }],
  error:   [{ f: 300, d: 200 }, { f: 200, d: 200 }],
};

// Play notification sound via system audio (fallback from Web Audio)
function playCustomSound(filePath) {
  if (audioBackend === 'none' || !fs.existsSync(filePath)) return false;
  try {
    let cmd = null;
    if (audioBackend === 'pipewire') {
      cmd = `XDG_RUNTIME_DIR=/run/user/$(id -u) pw-play "${filePath}" 2>/dev/null || paplay "${filePath}" 2>/dev/null`;
    } else if (audioBackend === 'pulseaudio') {
      cmd = `paplay "${filePath}" 2>/dev/null`;
    } else {
      cmd = `aplay -D default "${filePath}" 2>/dev/null || aplay "${filePath}" 2>/dev/null`;
    }
    require('child_process').exec(cmd, { timeout: 5000 });
    log('[Audio] Custom sound: ' + path.basename(filePath));
    return true;
  } catch (e) {
    log('[Audio] Custom sound error: ' + e.message);
    return false;
  }
}

function listCustomSounds() {
  const soundsDir = path.join(CONFIG_DIR, 'sounds');
  try {
    if (!fs.existsSync(soundsDir)) fs.mkdirSync(soundsDir, { recursive: true });
    return fs.readdirSync(soundsDir)
      .filter(f => /\.(wav|ogg|mp3|flac)$/i.test(f))
      .map(f => ({ name: f.replace(/\.[^.]+$/, ''), file: f }));
  } catch (e) {
    return [];
  }
}

function playNotificationSound(soundName) {
  if (audioBackend === 'none') return;
  // Check if it's a custom sound file
  if (soundName && soundName.startsWith('custom:')) {
    const fileName = soundName.slice(7);
    const filePath = path.join(CONFIG_DIR, 'sounds', fileName);
    playCustomSound(filePath);
    return;
  }
  try {
    const preset = SOUND_PRESETS[soundName] || SOUND_PRESETS.default;
    // Generate a combined WAV
    const sampleRate = 22050;
    let allSamples = [];
    for (const tone of preset) {
      const n = Math.floor(sampleRate * tone.d / 1000);
      for (let i = 0; i < n; i++) {
        const t = i / sampleRate;
        const env = Math.max(0, 1 - t / (tone.d / 1000));
        allSamples.push(Math.floor(Math.sin(2 * Math.PI * tone.f * t) * env * 32000));
      }
    }
    const dataSize = allSamples.length * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < allSamples.length; i++) {
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, allSamples[i])), 44 + i * 2);
    }

    // Write to temp file
    const tmpWav = path.join(os.tmpdir(), 'ha-companion-notif.wav');
    fs.writeFileSync(tmpWav, buf);

    // Play via best available method
    let cmd = null;
    if (audioBackend === 'pipewire') {
      cmd = `XDG_RUNTIME_DIR=/run/user/$(id -u) pw-play "${tmpWav}" 2>/dev/null || paplay "${tmpWav}" 2>/dev/null`;
    } else if (audioBackend === 'pulseaudio') {
      cmd = `paplay "${tmpWav}" 2>/dev/null`;
    } else if (audioBackend === 'alsa-dmix') {
      cmd = `aplay -D default "${tmpWav}" 2>/dev/null`;
    } else {
      cmd = `aplay "${tmpWav}" 2>/dev/null`;
    }
    // Fire and forget — don't block the notification
    require('child_process').exec(cmd, { timeout: 3000 }, () => {
      try { fs.unlinkSync(tmpWav); } catch (e) {}
    });
  } catch (e) {
    log('[Audio] playNotificationSound error: ' + e.message);
  }
}

// Generate notification sounds using Web Audio API (no external files needed)
const SOUND_GENERATORS = {
  default:  '(function(ctx){var t=ctx.currentTime;var notes=[[880,0,0.15],[880,0.2,0.15],[1047,0.45,0.3]];notes.forEach(function(n){var o=ctx.createOscillator();var g=ctx.createGain();o.connect(g);g.connect(ctx.destination);o.frequency.setValueAtTime(n[0],t+n[1]);g.gain.setValueAtTime(0.3,t+n[1]);g.gain.exponentialRampToValueAtTime(0.01,t+n[1]+n[2]);o.start(t+n[1]);o.stop(t+n[1]+n[2]);});})',
  success:  '(function(ctx){var t=ctx.currentTime;var notes=[[523,0,0.1],[659,0.12,0.1],[784,0.24,0.1],[1047,0.36,0.4]];notes.forEach(function(n){var o=ctx.createOscillator();var g=ctx.createGain();o.connect(g);g.connect(ctx.destination);o.frequency.setValueAtTime(n[0],t+n[1]);g.gain.setValueAtTime(0.3,t+n[1]);g.gain.exponentialRampToValueAtTime(0.01,t+n[1]+n[2]);o.start(t+n[1]);o.stop(t+n[1]+n[2]);});})',
  warning:  '(function(ctx){var t=ctx.currentTime;var notes=[[600,0,0.15],[400,0.2,0.15],[600,0.4,0.15],[400,0.6,0.15]];notes.forEach(function(n){var o=ctx.createOscillator();var g=ctx.createGain();o.type="square";o.connect(g);g.connect(ctx.destination);o.frequency.setValueAtTime(n[0],t+n[1]);g.gain.setValueAtTime(0.2,t+n[1]);g.gain.exponentialRampToValueAtTime(0.01,t+n[1]+n[2]);o.start(t+n[1]);o.stop(t+n[1]+n[2]);});})',
  error:    '(function(ctx){var t=ctx.currentTime;var notes=[[300,0,0.2],[200,0.25,0.2],[300,0.5,0.2],[200,0.75,0.3]];notes.forEach(function(n){var o=ctx.createOscillator();var g=ctx.createGain();o.type="sawtooth";o.connect(g);g.connect(ctx.destination);o.frequency.setValueAtTime(n[0],t+n[1]);g.gain.setValueAtTime(0.25,t+n[1]);g.gain.exponentialRampToValueAtTime(0.01,t+n[1]+n[2]);o.start(t+n[1]);o.stop(t+n[1]+n[2]);});})',
};

// ── Notification Channels ──
// Auto-created from HA data.channel, persisted in channels.json
// Per-channel: enabled, sound, priority, name
const CHANNELS_FILE = path.join(CONFIG_DIR, 'channels.json');
let channels = {};

function loadChannels() {
  try {
    if (fs.existsSync(CHANNELS_FILE)) {
      channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'));
    }
  } catch (e) {
    channels = {};
  }
}

function saveChannels() {
  try {
    fs.writeFileSync(CHANNELS_FILE, JSON.stringify(channels, null, 2));
  } catch (e) {
    log('[Channels] Save error: ' + e.message);
  }
}

function ensureChannel(channelId, channelName) {
  if (!channelId) return null;
  if (!channels[channelId]) {
    channels[channelId] = {
      name: channelName || channelId,
      enabled: true,
      sound: 'default',
      priority: 'default',
      created: Date.now(),
    };
    saveChannels();
    log('[Channels] Created: ' + channelId);
    // Notify overlay to refresh
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(
        `window.__haChannels?.refresh?.()`
      ).catch(() => {});
    }
  }
  return channels[channelId];
}

function getEffectiveNotifOptions(options) {
  const channelId = options.channel;
  if (!channelId || !channels[channelId]) return options;
  const ch = channels[channelId];
  if (!ch.enabled) return null; // channel disabled → suppress
  return {
    ...options,
    priority: options.priority || ch.priority || 'default',
    sound: options.sound || ch.sound || 'default',
  };
}

loadChannels();

// ── Notification Commands ──
// HA can send commands via notify that execute actions instead of showing a toast
function handleNotificationCommand(message, data) {
  if (!message || typeof message !== 'string') return false;
  const cmd = message.trim().toLowerCase();
  const d = data || {};

  switch (cmd) {
    case 'command_screen_on':
      runShell('vcgencmd display_power 1 2>/dev/null || xset dpms force on 2>/dev/null');
      if (displayCtrl) displayCtrl.forceOn('notify');
      log('[Command] screen_on');
      return true;

    case 'command_screen_off':
      runShell('vcgencmd display_power 0 2>/dev/null || xset dpms force off 2>/dev/null');
      if (displayCtrl) displayCtrl.forceOff('notify');
      log('[Command] screen_off');
      return true;

    case 'command_wg_up':
    case 'command_wg_down': {
      // Remote-assistance tunnel toggle (mini-PC Andrea). Guarded: harmless
      // no-op on hosts without ws-wg installed, so the same main.js ships
      // everywhere (Andrea no longer needs a local fork).
      // FIX 30/11/2026 (Simone AI): wgAction deve derivare dal messaggio matchato
      // (cmd), non da d.command: l'automazione invia SOLO message, quindi con
      // d.command assente WG-UP finiva sempre in 'down' (switch invertito: ON
      // avrebbe chiuso il tunnel!).
      const wgAction = (cmd === 'command_wg_up') ? 'up' : 'down';
      if (fs.existsSync('/usr/local/bin/ws-wg')) {
        runShell('sudo /usr/local/bin/ws-wg ' + wgAction);
        log('[Command] wg_' + wgAction);
      } else {
        log('[Command] wg_' + wgAction + ' ignored: ws-wg not installed on this host');
      }
      return true;
    }

    case 'command_screen_brightness_level':
      if (d.brightness !== undefined) {
        const val = Math.max(10, Math.min(100, parseInt(d.brightness)));
        // Try rpi-backlight
        try {
          const blPath = '/sys/class/backlight/rpi-backlight/brightness';
          if (fs.existsSync(blPath)) {
            const maxBright = parseInt(fs.readFileSync('/sys/class/backlight/rpi-backlight/max_brightness', 'utf8').trim());
            fs.writeFileSync(blPath, Math.round((val / 100) * maxBright).toString());
          }
        } catch (e) {}
        runShell('ddcutil setvcp 10 ' + val + ' --sleep-multiplier 0.1 2>/dev/null');
        log('[Command] brightness=' + val);
      }
      return true;

    case 'command_volume_level':
      if (d.volume_level !== undefined) {
        const vol = Math.max(0, Math.min(100, Math.round(parseFloat(d.volume_level) * 100)));
        runShell('amixer set Master ' + vol + '%');
        log('[Command] volume=' + vol + '%');
      }
      return true;

    case 'command_dnd':
      // Toggle app DND from HA
      const dndState = d.dnd;
      if (dndState !== undefined) {
        // Store DND in file for overlay to read
        try {
          const dndFile = path.join(CONFIG_DIR, 'dnd');
          fs.writeFileSync(dndFile, dndState ? '1' : '0');
        } catch (e) {}
        log('[Command] dnd=' + dndState);
      }
      return true;

    case 'command_bluetooth':
      if (d.bluetooth === 'turn_on' || d.bluetooth === 'turn_off') {
        runShell('bluetoothctl power ' + (d.bluetooth === 'turn_on' ? 'on' : 'off'));
        log('[Command] bluetooth ' + d.bluetooth);
      }
      return true;

    case 'command_fullscreen':
      // data.fullscreen: 'turn_on' | 'turn_off' | 'toggle' (default toggle).
      // Persisted like the overlay button so it survives a restart.
      if (mainWindow && !mainWindow.isDestroyed()) {
        const fsWant = d.fullscreen === 'turn_on' ? true
          : d.fullscreen === 'turn_off' ? false
          : !mainWindow.isFullScreen();
        mainWindow.setFullScreen(fsWant);
        config.fullscreen = fsWant;
        saveConfig(config);
        log('[Command] fullscreen=' + fsWant);
      }
      return true;

    case 'command_window':
      // data.window: 'minimize' | 'restore'. A fullscreen window is taken
      // out of fullscreen first (not persisted), as compositors won't
      // minimize a fullscreen surface.
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (d.window === 'minimize') {
          if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
          setTimeout(() => { if (!mainWindow.isDestroyed()) mainWindow.minimize(); }, 300);
          log('[Command] window=minimize');
        } else if (d.window === 'restore') {
          mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          // Wayland won't let a client un-minimize itself; ask the
          // compositor via foreign-toplevel (wlrctl) when available.
          if (process.env.WAYLAND_DISPLAY && fs.existsSync('/usr/bin/wlrctl')) {
            runShell('wlrctl toplevel focus app_id:ha-linux-companion');
          }
          if (config.fullscreen !== false) mainWindow.setFullScreen(true);
          log('[Command] window=restore');
        }
      }
      return true;

    case 'command_media':
      // data.media: 'next' | 'previous' | 'pause' | 'play'. Acts on every
      // slideshow card (HACS ha-media-card, <media-card>) on the shown
      // dashboard, the same way its arrow keys and pause button do. Cards
      // live in nested shadow roots. pause/play only change cards that are
      // not already in that state, so repeating a command is harmless.
      if (['next', 'previous', 'pause', 'play'].includes(d.media) && mainWindow && !mainWindow.isDestroyed()) {
        const act = {
          next: "if (typeof c._loadNext === 'function') { c._isManualNavigation = true; c._loadNext(); n++; }",
          previous: "if (typeof c._loadPrevious === 'function') { c._isManualNavigation = true; c._loadPrevious(); n++; }",
          pause: "if (!c._isPaused && typeof c._setPauseState === 'function') { c._setPauseState(true); c._pauseTimer(); n++; }",
          play: "if (c._isPaused && typeof c._setPauseState === 'function') { c._setPauseState(false); c._resumeTimer(); n++; }",
        }[d.media];
        const js = `(() => {
          const found = [];
          const walk = (root) => {
            for (const el of root.querySelectorAll('*')) {
              if (el.tagName === 'MEDIA-CARD') found.push(el);
              if (el.shadowRoot) walk(el.shadowRoot);
            }
          };
          walk(document);
          let n = 0;
          for (const c of found) { ${act} }
          return n;
        })()`;
        mainWindow.webContents.executeJavaScript(js)
          .then(n => log('[Command] media=' + d.media + ' (' + n + ' card(s))'))
          .catch(e => log('[Command] media failed: ' + e.message));
      }
      return true;

    case 'command_reboot':
    case 'command_shutdown': {
      // Same as the overlay's Reboot/Shutdown buttons, via logind (needs
      // polkit to allow it for this user). Short delay so the HTTP push
      // reply still reaches HA.
      const verb = cmd === 'command_reboot' ? 'reboot' : 'poweroff';
      log('[Command] ' + verb);
      setTimeout(() => runShell('systemctl ' + verb + ' 2>/dev/null || sudo -n ' + verb + ' 2>/dev/null'), 1500);
      return true;
    }

    case 'command_app_update_check':
      // Refresh the update entities in HA (sensor update_state +
      // binary_sensor update_available)
      log('[Command] app_update_check from HA');
      checkForUpdates('ha');
      return true;

    case 'command_app_update':
      // Install an update from GitHub, same path as the ⚙ menu. Fire and
      // forget: the HTTP push reply goes back at once and the progress is
      // reported through update_state. Optional data.tag pins the version.
      log('[Command] app_update' + (d.tag ? ' ' + d.tag : ' (latest)') + ' from HA');
      performUpdate(updater.sanitizeTag(d.tag), 'ha');
      return true;

    case 'command_fan': {
      // data.temperature: switch-on temperature in °C
      // data.level: minimum speed step 1-4 that always runs (0 = automatic)
      // Persisted, as the kernel falls back to config.txt on every boot.
      const fan = setFan(d.temperature, d.level);
      if (fan) {
        config.fanTemperature = fan.temperature;
        config.fanLevel = fan.level;
        saveConfig(config);
        setTimeout(() => updateSensors(), 5000); // report the new fan state
      }
      return true;
    }

    case 'command_update_sensors':
      // Force immediate sensor update
      updateSensors();
      log('[Command] update_sensors');
      return true;

    case 'command_open_url':
      if (d.url && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(d.url);
        log('[Command] open_url=' + d.url);
      }
      return true;

    case 'command_navigate':
      if (d.navigate && mainWindow && !mainWindow.isDestroyed()) {
        const baseUrl = config.url.replace(/\/$/, '');
        mainWindow.loadURL(baseUrl + '/' + d.navigate.replace(/^\//, ''));
        log('[Command] navigate=' + d.navigate);
      }
      return true;

    case 'command_restart_app':
      log('[Command] restart_app');
      app.relaunch();
      app.exit(0);
      return true;

    case 'command_reload_dashboard':
      log('[Command] reload_dashboard');
      if (mainWindow && !mainWindow.isDestroyed()) {
        // Full chain reload (auth → overlay → WS), not just the renderer
        // page: after a failed first injection a bare mainWindow.reload()
        // leaves authInjected=true and the companion layer dead.
        loadDashboard();
      }
      return true;

    case 'command_set_wallpaper':
      // Set HA dashboard background via CSS injection
      if (d.url && mainWindow && !mainWindow.isDestroyed()) {
        var bgUrl = d.url;
        mainWindow.webContents.executeJavaScript(
          'document.body.style.backgroundImage="url(' + JSON.stringify(bgUrl) + ')"; document.body.style.backgroundSize="cover";'
        ).catch(function(){});
        log('[Command] set_wallpaper');
      }
      return true;

    case 'command_set_theme':
      // Set HA theme via WebSocket
      if (d.theme && haWs && haWs.readyState === 1) {
        haWs.send(JSON.stringify({
          id: ++wsMsgId, type: 'call_service',
          domain: 'frontend', service: 'set_theme',
          service_data: { name: d.theme }
        }));
        log('[Command] set_theme=' + d.theme);
      }
      return true;

    default:
      // Check if message starts with 'command_' — if so, log unknown but don't show toast
      if (cmd.startsWith('command_')) {
        log('[Command] Unknown command: ' + cmd);
        return true; // consume it anyway
      }
      return false; // not a command, show as regular notification
  }
}

function showNotification(title, message, options = {}) {
  // Channel filtering
  if (options.channel) {
    ensureChannel(options.channel, options.channelName);
    const effective = getEffectiveNotifOptions(options);
    if (!effective) {
      log('[Notify] Suppressed (channel "' + options.channel + '" disabled)');
      return;
    }
    options = effective;
  }

  const priority = options.priority || 'default';
  const soundName = options.sound || 'default';
  log('[Notify] ' + title + ': ' + message + ' [' + priority + ']' + (options.channel ? ' ch=' + options.channel : ''));
  addToHistory(title, message);

  // Play sound via system audio
  playNotificationSound(soundName);

  // Send toast to overlay in main window
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.executeJavaScript(
        `window.__haToast?.show(${JSON.stringify({
          title,
          message,
          priority,
          icon: options.icon,
          sound: false,
          duration: options.duration,
          actions: options.actions,
          channel: options.channel,
        })})`
      );
    } catch (e) {
      log('[Notify] Toast inject error: ' + e.message);
    }
  }
}

// ── Desktop entry (auto-installed app icon) ──
// HA's frontend re-renders its DOM on reconnects/theme changes and can wipe
// the injected companion overlay (topbar/menu disappear). This watchdog
// re-injects the overlay when that happens.
let overlayWatchdogTimer = null;
function startOverlayWatchdog() {
  if (overlayWatchdogTimer) clearInterval(overlayWatchdogTimer);
  overlayWatchdogTimer = setInterval(async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const alive = await mainWindow.webContents.executeJavaScript("!!document.getElementById('ha-comp-topbar')", true);
      if (alive) return;
      log('[Overlay] wiped by HA re-render — re-injecting');
      mainWindow.webContents.executeJavaScript('window.__haCompanionMenu = false');
      const overlayJs = fs.readFileSync(path.join(__dirname, 'views', 'overlay.js'), 'utf8');
      await mainWindow.webContents.executeJavaScript(overlayJs);
    } catch (_) {}
  }, 20000);
  if (overlayWatchdogTimer.unref) overlayWatchdogTimer.unref();
}

function installDesktopEntry() {
  try {
    const home = os.homedir();
    const electronBin = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron');
    const appDir = path.join(__dirname, '..');
    const icon = path.join(appDir, 'assets', 'icon.png');
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=HA Linux Companion',
      'Comment=Home Assistant companion panel',
      'Exec=' + electronBin + ' ' + appDir + ' --no-sandbox %U',
      'Icon=' + icon,
      'Terminal=false',
      'Categories=Utility;',
      'StartupWMClass=ha-linux-companion',
      'X-GNOME-Autostart-enabled=false',
    ].join(String.fromCharCode(10));
    const appsDir = path.join(home, '.local', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.writeFileSync(path.join(appsDir, 'ha-linux-companion.desktop'), entry + String.fromCharCode(10));
    // copy onto the Desktop folder when it exists (localized names included)
    for (const d of ['Desktop', 'Scrivania', 'Bureau', 'Schreibtisch']) {
      const desk = path.join(home, d);
      try {
        if (fs.statSync(desk).isDirectory()) {
          fs.writeFileSync(path.join(desk, 'ha-linux-companion.desktop'), entry + String.fromCharCode(10));
          break;
        }
      } catch (_) {}
    }
    try { runShell('update-desktop-database ' + appsDir + ' 2>/dev/null || true'); } catch (_) {}
    log('[Desktop] application entry installed');
  } catch (e) { log('[Desktop] entry error: ' + e.message); }
}

function setDisplayOption(key, value) {
  try {
    config = loadConfig();
    config[key] = value;
    saveConfig(config);
    if (displayCtrl) displayCtrl.applyConfig(config);
    log('[DSP] config updated: ' + key + '=' + value);
    createTray(); // rebuild menu radios
  } catch (e) { log('[DSP] setDisplayOption error: ' + e.message); }
}

function createTray() {
  try {
    tray = new Tray(path.join(__dirname, '..', 'assets', 'icon.png'));
    const contextMenu = Menu.buildFromTemplate([
      { label: '🏠 Dashboard', click: () => { if (mainWindow) mainWindow.show(); } },
      { label: '🔄 Reload', click: () => { if (mainWindow) mainWindow.webContents.reload(); } },
      { type: 'separator' },
      { label: '⛶ Toggle Fullscreen', click: () => {
        if (mainWindow) {
          mainWindow.setFullScreen(!mainWindow.isFullScreen());
        }
      }},
      { type: 'separator' },
      {
        label: '_Display (TouchSense)',
        submenu: [
          { label: 'Always On', type: 'radio',
            checked: (config.displayMode || 'alwaysOn') === 'alwaysOn',
            click: () => setDisplayOption('displayMode', 'alwaysOn') },
          { label: 'Touch Wake', type: 'radio',
            checked: config.displayMode === 'touchWake',
            click: () => setDisplayOption('displayMode', 'touchWake') },
          { label: 'Presence Wake', type: 'radio',
            checked: config.displayMode === 'presenceWake',
            click: () => setDisplayOption('displayMode', 'presenceWake') },
          { type: 'separator' },
          ...[1, 5, 10, 30].map(min => ({
            label: min + ' min timeout', type: 'radio',
            checked: Number(config.displayTimeoutMin || 5) === min,
            click: () => setDisplayOption('displayTimeoutMin', min) })),
          { type: 'separator' },
          { label: 'Presence entity: ' + (config.presenceEntity || 'none'),
            click: () => {
              dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'Presence entity',
                message: 'Presence entity per Presence Wake',
                detail: 'Entita attuale: ' + (config.presenceEntity || 'nessuna') + '\n\nImpostala nel file ~/.config/ha-linux-companion/config.json campo "presenceEntity" (es. binary_sensor.pir_ingresso), poi usa Reload. La sottoscrizione parte al prossimo avvio o dopo Disconnect/Connect.',
                buttons: ['OK'],
              }).catch(() => {});
            } },
          { label: 'Wake display now',
            click: () => { if (displayCtrl) displayCtrl.wake('manual'); } },
        ],
      },
      { type: 'separator' },
      { label: '⚙️ Settings', click: () => { loadLoginView(); mainWindow.show(); } },
      { label: '❌ Disconnect', click: () => {
        auth.logout();
        haClient = null;
        stopSensorUpdates();
        config = loadConfig();
        loadLoginView();
        mainWindow.show();
      }},
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]);
    tray.setToolTip('HA Linux Companion');
    tray.setContextMenu(contextMenu);
    tray.on('click', () => { if (displayCtrl) displayCtrl.wake('tray'); if (mainWindow) mainWindow.show(); });
  } catch (err) {
    console.log('Tray not available:', err.message);
  }
}

// ── IPC Handlers ──
ipcMain.handle('get-config', () => config);

ipcMain.handle('connect', async (event, { url: haUrl, token, deviceName }) => {
  try {
    haUrl = haUrl.replace(/\/+$/, '');
    const result = await auth.loginWithToken(haUrl, token);
    
    if (!result.success) {
      return { success: false, error: result.error || 'Connection failed' };
    }

    // Register device
    const accessToken = auth.getAccessToken();
    const client = new HAClient(haUrl, accessToken);
    const registered = await client.registerDevice(deviceName || os.hostname());

    config = loadConfig();
    config.deviceName = deviceName || os.hostname();
    config.deviceId = client.deviceId;
    config.webhookId = client.webhookId;
    config.registered = registered;
    config.fullscreen = true;
    saveConfig(config);

    haClient = client;

    if (registered) {
      log('[AUTH] Device registered via token, webhookId:', client.webhookId);
      startSensorUpdates();
    }

    loadDashboard();
    return { success: true, registered };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('disconnect', () => {
  config = {};
  saveConfig(config);
  stopSensorUpdates();
  haClient = null;
  loadLoginView();
  return { success: true };
});

ipcMain.handle('toggle-fullscreen', () => {
  if (mainWindow) {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
    config.fullscreen = mainWindow.isFullScreen();
    saveConfig(config);
    return mainWindow.isFullScreen();
  }
  return false;
});

ipcMain.handle('get-sensors', async () => {
  return collectSensors();
});

ipcMain.handle('get-version', () => APP_VERSION);

ipcMain.handle('get-locales', () => {
  const localesDir = path.join(__dirname, 'locales');
  const supportedLangs = ['it', 'en', 'de'];
  const locales = {};
  for (const lang of supportedLangs) {
    const filePath = path.join(localesDir, lang, 'translation.json');
    try { locales[lang] = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) {}
  }
  return locales;
});

// ── Notification History ──
const NOTIF_HISTORY_MAX = 50;
const notifHistory = [];

ipcMain.handle('get-notification-history', () => notifHistory);

ipcMain.handle('play-notification-sound', (event, sound) => {
  playNotificationSound(sound || 'default');
  return true;
});

ipcMain.handle('list-custom-sounds', () => listCustomSounds());

ipcMain.handle('get-channels', () => channels);
ipcMain.handle('update-channel', (event, id, settings) => {
  if (!channels[id]) return { error: 'not found' };
  Object.assign(channels[id], settings);
  saveChannels();
  return channels[id];
});
ipcMain.handle('delete-channel', (event, id) => {
  delete channels[id];
  saveChannels();
  return true;
});

// ── Display Controls ──
ipcMain.handle('display-on', () => {
  if (displayCtrl) displayCtrl.wake('manual-on');
  runShell('vcgencmd display_power 1 2>/dev/null || xset dpms force on 2>/dev/null');
  log('[Display] ON');
  return true;
});
ipcMain.handle('display-off', () => {
  runShell('vcgencmd display_power 0 2>/dev/null || xset dpms force off 2>/dev/null');
  log('[Display] OFF');
  if (displayCtrl && !displayCtrl.screenOff) { try { displayCtrl._screenOff(); } catch (_) {} }
  return true;
});
ipcMain.handle('set-display-options', (event, opts) => {
  try {
    config = loadConfig();
    for (const [k, v] of Object.entries(opts || {})) config[k] = v;
    saveConfig(config);
    if (displayCtrl) displayCtrl.applyConfig(config);
    // presence entity changed → resubscribe requires WS reconnect
    if (Object.keys(opts || {}).includes('presenceEntity')) connectNotifications();
    log('[DSP] display options updated: ' + JSON.stringify(opts));
    return { success: true };
  } catch (e) {
    log('[DSP] set-display-options error: ' + e.message);
    return { success: false, error: e.message };
  }
});
ipcMain.handle('get-display-state', () => {
  const r = runShell('vcgencmd display_power 2>/dev/null');
  return r.includes('display_power=1') ? 'on' : r.includes('display_power=0') ? 'off' : 'unknown';
});

// ── System Power ──
ipcMain.handle('reboot-system', () => {
  log('[System] Reboot requested');
  runShell('sudo reboot 2>/dev/null || systemctl reboot 2>/dev/null');
  return true;
});
ipcMain.handle('shutdown-system', () => {
  log('[System] Shutdown requested');
  runShell('sudo poweroff 2>/dev/null || systemctl poweroff 2>/dev/null');
  return true;
});

// ── CPU Governor ──
ipcMain.handle('get-governor', () => {
  return runShell('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null') || 'unknown';
});
ipcMain.handle('set-governor', (event, gov) => {
  if (['performance','powersave','ondemand','conservative','schedutil'].includes(gov)) {
    runShell('echo ' + gov + ' | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor 2>/dev/null');
    log('[CPU] Governor set to ' + gov);
  }
  return true;
});

// ── Network Info ──
ipcMain.handle('get-network-info', () => {
  const info = {};
  // WiFi
  const iwgetid = runShell('iwgetid -r 2>/dev/null');
  info.ssid = iwgetid || null;
  if (info.ssid) {
    const iwconfig = runShell('iwconfig wlan0 2>/dev/null');
    const sigMatch = iwconfig.match(/Signal level=(-?\d+) dBm/);
    info.signalDbm = sigMatch ? parseInt(sigMatch[1]) : null;
    info.signalPercent = info.signalDbm !== null ? Math.min(100, Math.max(0, 2 * (info.signalDbm + 100))) : null;
  }
  // IP
  info.ipAddress = runShell('hostname -I 2>/dev/null').split(' ')[0] || null;
  // Gateway
  const gw = runShell('ip route show default 2>/dev/null');
  const gwMatch = gw.match(/via (\S+)/);
  info.gateway = gwMatch ? gwMatch[1] : null;
  // Interface
  const ifaceMatch = gw.match(/dev (\S+)/);
  info.interface = ifaceMatch ? ifaceMatch[1] : null;
  // DNS
  const dns = runShell('cat /etc/resolv.conf 2>/dev/null');
  const dnsMatch = dns.match(/nameserver (\S+)/);
  info.dns = dnsMatch ? dnsMatch[1] : null;
  return info;
});

// ── Audio Output Selector ──
ipcMain.handle('get-audio-outputs', () => {
  const outputs = [];
  const pactl = runShell('pactl list sinks short 2>/dev/null');
  if (pactl) {
    pactl.split('\n').forEach(line => {
      if (!line.trim()) return;
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        const sinkId = parts[0];
        const name = parts[1];
        // Get description
        const desc = runShell('pactl get-sink-property ' + sinkId + ' node.description 2>/dev/null');
        const descClean = desc.replace(/^\s*"|"\s*$/g, '').trim() || name;
        // Check if default
        const defSink = runShell('pactl get-default-sink 2>/dev/null');
        outputs.push({ id: sinkId, name, description: descClean, isDefault: defSink === name });
      }
    });
  }
  // Fallback: amixer
  if (!outputs.length) {
    const amixer = runShell('amixer controls 2>/dev/null');
    if (amixer.includes('Master')) outputs.push({ id: '0', name: 'ALSA Master', description: 'Default Audio', isDefault: true });
  }
  return outputs;
});
ipcMain.handle('set-audio-output', (event, sinkName) => {
  runShell('pactl set-default-sink ' + sinkName + ' 2>/dev/null');
  log('[Audio] Output set to ' + sinkName);
  return true;
});

// ── Hardware Info ──
ipcMain.handle('get-hardware-info', () => {
  const hw = {};
  // Board model
  hw.boardModel = runShell('cat /sys/firmware/devicetree/base/model 2>/dev/null') || runShell('hostnamectl --static 2>/dev/null') || 'Unknown';
  // CPU
  hw.cpuModel = runShell('lscpu 2>/dev/null | grep "Model name" | cut -d: -f2').trim() || 'Unknown';
  hw.cpuCores = parseInt(runShell('nproc 2>/dev/null')) || 1;
  hw.cpuFreq = runShell('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq 2>/dev/null');
  if (hw.cpuFreq) hw.cpuFreqMhz = Math.round(parseInt(hw.cpuFreq) / 1000);
  const cpuTempC = readThermalZoneTemperatures().sort((a, b) => {
    const priority = thermalSensorPriority(a) - thermalSensorPriority(b);
    if (priority !== 0) return priority;
    return b.temp - a.temp;
  })[0]?.temp;
  if (cpuTempC !== undefined) hw.cpuTempC = cpuTempC.toFixed(1);
  // RAM
  const memInfo = runShell('free -m 2>/dev/null');
  const memMatch = memInfo.match(/Mem:\s+(\d+)\s+(\d+)/);
  if (memMatch) {
    hw.ramTotalMb = parseInt(memMatch[1]);
    hw.ramUsedMb = parseInt(memMatch[2]);
    hw.ramPercent = Math.round((parseInt(memMatch[2]) / parseInt(memMatch[1])) * 100);
  }
  // Disk
  const diskInfo = runShell('df -h / 2>/dev/null | tail -1');
  const diskMatch = diskInfo.match(/(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%/);
  if (diskMatch) {
    hw.diskTotal = diskMatch[1];
    hw.diskUsed = diskMatch[2];
    hw.diskFree = diskMatch[3];
    hw.diskPercent = parseInt(diskMatch[4]);
  }
  // Uptime
  hw.uptime = runShell('uptime -p 2>/dev/null').replace('up ', '') || 'unknown';
  // Serial
  hw.serial = runShell('cat /sys/firmware/devicetree/base/serial-number 2>/dev/null') || null;
  // OS
  hw.os = runShell('cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d\'"\' -f2') || 'Linux';
  // Kernel
  hw.kernel = runShell('uname -r 2>/dev/null');
  // Electron/Node versions
  hw.electronVersion = process.versions.electron;
  hw.nodeVersion = process.version;
  // App version
  hw.appVersion = APP_VERSION;
  // Arch
  hw.arch = process.arch;
  return hw;
});

// ── Update Channel ──
ipcMain.handle('check-updates', async () => {
  try {
    const current = APP_VERSION;
    // Latest comes from git TAGS: several versions shipped tag-only
    // (v4.2.x-v4.3.x) and /releases would report a stale v4.1.4. The same
    // check keeps the HA update entities in sync with what the menu shows.
    const r = await checkForUpdates('menu');
    if (!r.latest) return { error: r.error || 'check failed' };
    return {
      current,
      latestStable: { tag: r.latest.tag, name: r.latest.name, url: r.latest.url },
      latestDev: null,
      canAutoUpdate: true,
    };
  } catch (e) {
    return { error: e.message };
  }
});

ipcMain.handle('apply-update', async (_e, tag) => {
  // Shared with the HA command command_app_update (restart strategy,
  // status for HA and confirmation toast are all in performUpdate).
  return performUpdate(tag, 'menu');
});

// ── Night Schedule ──
const SCHEDULE_FILE = path.join(CONFIG_DIR, 'schedule.json');
let nightSchedule = { enabled: false, offTime: '23:00', onTime: '07:00' };
try {
  if (fs.existsSync(SCHEDULE_FILE)) nightSchedule = { ...nightSchedule, ...JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8')) };
} catch (e) {}

function saveSchedule() {
  try { fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(nightSchedule, null, 2)); } catch (e) {}
}

// Check schedule every minute
let lastScheduleAction = null;
setInterval(() => {
  if (!nightSchedule.enabled) return;
  const now = new Date();
  const hhmm = now.getHours().toString().padStart(2, '0') + ':' + now.getMinutes().toString().padStart(2, '0');
  if (hhmm === nightSchedule.offTime && lastScheduleAction !== 'off-' + hhmm) {
    lastScheduleAction = 'off-' + hhmm;
    runShell('vcgencmd display_power 0 2>/dev/null || xset dpms force off 2>/dev/null');
    log('[Schedule] Display OFF at ' + hhmm);
  }
  if (hhmm === nightSchedule.onTime && lastScheduleAction !== 'on-' + hhmm) {
    lastScheduleAction = 'on-' + hhmm;
    runShell('vcgencmd display_power 1 2>/dev/null || xset dpms force on 2>/dev/null');
    log('[Schedule] Display ON at ' + hhmm);
  }
}, 30000);

ipcMain.handle('get-schedule', () => nightSchedule);
ipcMain.handle('set-schedule', (event, s) => {
  nightSchedule = { ...nightSchedule, ...s };
  saveSchedule();
  return nightSchedule;
});

function addToHistory(title, message) {
  notifHistory.unshift({ title, message, time: new Date().toISOString() });
  if (notifHistory.length > NOTIF_HISTORY_MAX) notifHistory.pop();
}

// ── System Controls ──
const { execSync } = require('child_process');

function runShell(cmd) {
  try {
    const buf = execSync(cmd, { timeout: 5000, encoding: 'utf8', stdio: ['pipe','pipe','pipe'] });
    return (buf || '').toString().trim();
  } catch (e) {
    return '';
  }
}

ipcMain.handle('set-volume', (event, vol) => {
  runShell('amixer set Master ' + vol + '%');
  log('[System] Volume set to ' + vol + '%');
  return true;
});

ipcMain.handle('set-mute', (event, muted) => {
  runShell('amixer set Master ' + (muted ? 'mute' : 'unmute'));
  return true;
});

ipcMain.handle('set-brightness', (event, val) => {
  // Try ddcutil first (external monitors)
  const r = runShell('ddcutil setvcp 10 ' + val + ' --sleep-multiplier 0.1 2>/dev/null');
  if (!r) {
    // Raspberry Pi — try rpi-backlight first, then pwm
    try {
      const blPath = '/sys/class/backlight/rpi-backlight/brightness';
      if (fs.existsSync(blPath)) {
        const maxBright = parseInt(fs.readFileSync('/sys/class/backlight/rpi-backlight/max_brightness', 'utf8').trim());
        const newVal = Math.round((val / 100) * maxBright);
        fs.writeFileSync(blPath, newVal.toString());
      }
    } catch (e) {
      log('[System] Brightness failed: ' + e.message);
    }
  }
  log('[System] Brightness set to ' + val + '%');
  return true;
});

ipcMain.handle('bluetooth-scan', async () => {
  const output = runShell('bluetoothctl --timeout 5 scan on 2>/dev/null; bluetoothctl devices 2>/dev/null');
  if (!output) return [];
  const devices = [];
  output.split('\n').forEach(line => {
    const m = line.match(/Device ([0-9A-F:]+) (.+)/i);
    if (m) devices.push({ mac: m[1], name: m[2] });
  });
  return devices;
});

ipcMain.handle('bluetooth-connect', (event, mac) => {
  runShell('bluetoothctl trust ' + mac + ' && bluetoothctl connect ' + mac);
  return true;
});

ipcMain.handle('get-system-info', () => {
  let volume = 50;
  const volOut = runShell('amixer get Master 2>/dev/null');
  const volMatch = volOut.match(/\[(\d+)%\]/);
  if (volMatch) volume = parseInt(volMatch[1]);

  return {
    volume,
    brightness: 100,
    hasBacklight: fs.existsSync('/sys/class/backlight/rpi-backlight/brightness') || runShell('ddcutil detect 2>/dev/null').includes('Display'),
    deviceName: config ? config.deviceName : 'Unknown',
    version: 'v' + APP_VERSION,
    sensors: config && config.registered ? 'active' : 'inactive',
    audioBackend,
  };
});

ipcMain.handle('get-audio-status', () => ({
  backend: audioBackend,
  needsSetup: audioBackend === 'alsa' || audioBackend === 'none',
  suggestion: audioBackend === 'alsa' ? 'Install PipeWire for proper audio mixing (prevents conflicts with squeezelite/LMS)'
             : audioBackend === 'none' ? 'No audio device detected'
             : null,
}));

ipcMain.handle('setup-audio', async () => {
  const script = path.join(__dirname, '..', 'scripts', 'setup-audio.sh');
  if (!fs.existsSync(script)) return { success: false, error: 'setup-audio.sh not found' };
  try {
    const { execSync } = require('child_process');
    const out = execSync('bash "' + script + '"', { timeout: 60000 }).toString();
    detectAudioBackend(); // re-detect
    return { success: true, output: out, backend: audioBackend };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('logout', () => {
  stopSensorUpdates();
  auth.logout();
  haClient = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.removeAllListeners('did-finish-load');
    mainWindow.loadFile(path.join(__dirname, 'views', 'login.html'));
  }
  return true;
});

ipcMain.handle('quit', () => {
  app.quit();
});

ipcMain.handle('login-with-credentials', async (event, { url: haUrl, username, password, deviceName }) => {
  try {
    haUrl = haUrl.replace(/\/+$/, '');
    
    // Use auth module for credential login
    const result = await auth.loginWithCredentials(haUrl, username, password);
    
    // Check if MFA is required
    if (result.mfa_required) {
      return {
        mfa_required: true,
        flow_id: result.flow_id,
        hass_url: result.hass_url,
      };
    }
    
    // Register device
    const accessToken = auth.getAccessToken();
    const client = new HAClient(haUrl, accessToken);
    const registered = await client.registerDevice(deviceName || os.hostname());

    config = loadConfig();
    config.deviceName = deviceName || os.hostname();
    config.deviceId = client.deviceId;
    config.webhookId = client.webhookId;
    config.registered = registered;
    config.fullscreen = true;
    saveConfig(config);

    haClient = client;

    if (registered) {
      log('[AUTH] Device registered, webhookId:', client.webhookId);
      startSensorUpdates();
    }
    loadDashboard();
    return { success: true, registered };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Submit 2FA code ──
ipcMain.handle('submit-mfa', async (event, { url: haUrl, flowId, mfaCode }) => {
  try {
    const result = await auth.submitMfa(haUrl, flowId, mfaCode);
    
    // Register device
    const accessToken = auth.getAccessToken();
    const client = new HAClient(haUrl.replace(/\/+$/, ''), accessToken);
    const registered = await client.registerDevice(os.hostname());

    config = loadConfig();
    config.deviceName = os.hostname();
    config.deviceId = client.deviceId;
    config.webhookId = client.webhookId;
    config.registered = registered;
    config.fullscreen = true;
    saveConfig(config);

    haClient = client;
    loadDashboard();
    return { success: true, registered };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Quit app ──
ipcMain.on('quit', () => app.quit());

// ── App Lifecycle ──
app.whenReady().then(async () => {
  config = loadConfig();

  // Wire auth module logger
  auth.setLogger(log);

  // Detect audio backend for notification sounds
  detectAudioBackend();

  // Re-apply the fan temperature chosen from HA (reset by every boot)
  if (config.fanTemperature) setFan(config.fanTemperature, config.fanLevel);

  // Start push notification server first (needed before device registration)
  startPushServer();

  // Restore HA session using auth module
  // This handles token refresh automatically and NEVER wipes config
  if (config.url) {
    log('[AUTH] Attempting to restore session...');
    const authResult = await auth.initFromSavedSession();
    
    if (authResult && auth.getAccessToken()) {
      // Session restored successfully
      const token = auth.getAccessToken();
      haClient = new HAClient(config.url, token);
      if (config.deviceId) haClient.deviceId = config.deviceId;
      if (config.webhookId) haClient.webhookId = config.webhookId;

      // Reload config in case auth module updated tokens
      config = loadConfig();
      
      log('[AUTH] Session restored, token active');

      // Wait for push server to be ready, then update push_url
      // FIX 30/11/2026 (Simone AI): RETRY finche' l'update non riesce. Al boot
      // l'app parte prima del container HA: il vecchio tentativo singolo
      // prendeva ECONNREFUSED e lasciava push_url stantio (porta morta) e
      // notifiche/comandi command_wg_* muti.
      // FIX 15/12/2026 (v4.5.1): un tentativo alla volta (l'interval a 2 s
      // accavallava richieste ancora pendenti), fase rapida ogni 2 s per
      // ~60 tentativi e poi fase lenta ogni 60 s finché HA non accetta: se HA
      // resta giù più di 2 min al boot la push_url restava stantia. Non
      // registra mai un URL loopback (rete ancora giù).
      let pushRegTries = 0;
      const registerPushUrl = () => {
        if (!(pushPort > 0 && haClient)) { setTimeout(registerPushUrl, 1000); return; }
        const ip = getLocalIP();
        if (ip === '127.0.0.1') { setTimeout(registerPushUrl, 2000); return; } // network not up yet
        pushRegTries++;
        const retryIn = pushRegTries < 60 ? 2000 : 60000;
        Promise.resolve(haClient.updatePushUrl(`http://${ip}:${pushPort}/notify`, pushToken))
          .then((ok) => { if (!ok) setTimeout(registerPushUrl, retryIn); })
          .catch(() => setTimeout(registerPushUrl, retryIn));
      };
      registerPushUrl();
      
      // Start HA connection health monitor
      startHealthCheck();
    } else {
      log('[AUTH] Could not restore session, login required');
      // Don't wipe config — keep the URL and device info for next login
    }
  }

  createMainWindow();
  createTray();
  try { installDesktopEntry(); } catch (_) {}

  // ── Display sense (TouchSense): screen-off with wake on touch / presence ──
  displayCtrl = new DisplayController(log);
  displayCtrl.on('blanked', () => {
    try { updateSensors(); } catch (_) {} // refresh display_state sensor
    // Overlay fallback ONLY when real DPMS off is unavailable (backend 'overlay' or dpms failed)
    if (displayCtrl.backend === 'wayland' || displayCtrl.backend === 'x11') return;
    try {
      if (blankWindow && !blankWindow.isDestroyed()) return;
      const { width, height } = screen.getPrimaryDisplay().bounds;
      blankWindow = new BrowserWindow({
        x: 0, y: 0, width, height,
        frame: false, show: true, resizable: false, movable: false,
        skipTaskbar: true, alwaysOnTop: true, focusable: false,
        backgroundColor: '#000000',
        webPreferences: { contextIsolation: true, nodeIntegration: false },
      });
      blankWindow.setFullScreen(true);
      // Wayland (labwc): an unfocusable window is not granted real fullscreen
      // and gets clipped to the work area, leaving the panel's height of the
      // dashboard visible at the bottom. Force the full display size again.
      const cover = () => {
        if (!blankWindow || blankWindow.isDestroyed()) return;
        const b = blankWindow.getBounds();
        if (b.width < width || b.height < height) blankWindow.setBounds({ x: 0, y: 0, width, height });
      };
      setTimeout(cover, 300);
      setTimeout(cover, 1500);
      blankWindow.loadURL('data:text/html,<html><body style="margin:0;background:%23000;overflow:hidden;cursor:none"></body></html>');
      blankWindow.on('closed', () => { blankWindow = null; });
      log('[DSP] blank overlay shown');
    } catch (err) { log('[DSP] overlay error: ' + err.message); }
  });
  displayCtrl.on('backend-learned', (backend) => {
    try {
      config = loadConfig();
      config.displayBackend = backend;
      saveConfig(config);
      log('[DSP] learned backend persisted: ' + backend);
    } catch (e) { log('[DSP] persist backend error: ' + e.message); }
  });
  displayCtrl.on('restored', () => {
    try {
      if (blankWindow && !blankWindow.isDestroyed()) { blankWindow.destroy(); blankWindow = null; }
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
    } catch (_) {}
    try { updateSensors(); } catch (_) {} // refresh display_state sensor
  });
  try { await displayCtrl.init(config); } catch (e) { log('[DSP] init failed: ' + e.message); }
});

app.on('window-all-closed', () => {
  // Keep running in tray on Linux
});

app.on('before-quit', () => {
  if (displayCtrl) { try { displayCtrl.stop(); } catch (_) {} }
  stopSensorUpdates();
  stopHealthCheck();
  stopPushServer();
  auth.cleanup();
});

// Prevent certificate errors for self-signed certs
// Accept all self-signed certs (home/local networks)
app.commandLine.appendSwitch('ignore-certificate-errors');
