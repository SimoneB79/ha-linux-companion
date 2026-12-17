// ── Self-updater ─────────────────────────────────────────────────────────────
// Checks GitHub releases and applies an update from the tag source tarball.
// Written dependency-free (core modules only) so it can be unit-tested with
// plain node, outside Electron: every entry point takes explicit arguments.
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const REPO = 'SimoneB79/ha-linux-companion';
const UA = 'ha-linux-companion-updater';

function httpsGet(url, opts, redirects) {
  redirects = redirects || 0;
  return new Promise((resolve, reject) => {
    if (redirects > 4) return reject(new Error('too many redirects'));
    const req = https.get(url, Object.assign({ headers: { 'User-Agent': UA }, timeout: 15000 }, opts || {}), (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpsGet(new URL(res.headers.location, url).toString(), opts, redirects + 1));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
  });
}

// Latest version = highest semver among git tags (NOT /releases: several
// versions were shipped as tag-only, e.g. v4.2.x–v4.3.x, and /releases would
// report a stale v4.1.4 as "latest").
async function fetchLatestStable() {
  const res = await httpsGet('https://api.github.com/repos/' + REPO + '/tags?per_page=30');
  let body = '';
  res.setEncoding('utf8');
  for await (const chunk of res) body += chunk;
  const tags = JSON.parse(body);
  if (!Array.isArray(tags) || !tags.length) throw new Error('unexpected GitHub API response');
  const parsed = tags.map((t) => t.name).filter((n) => /^v?\d+\.\d+\.\d+$/.test(n));
  let best = null;
  for (const t of parsed) {
    if (!best || isNewer(t, best)) best = t;
  }
  const tag = best.startsWith('v') ? best : 'v' + best;
  return { tag, name: tag, url: 'https://github.com/' + REPO + '/releases/tag/' + tag };
}

// Compare dotted version strings ('4.3.9' vs '4.10.0') numerically.
function isNewer(candidate, current) {
  const num = (v) => String(v).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const a = num(candidate), b = num(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

function downloadToFile(url, dest) {
  return new Promise(async (resolve, reject) => {
    try {
      const res = await httpsGet(url);
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    } catch (e) { reject(e); }
  });
}

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) return reject(new Error(cmd + ' failed: ' + (stderr || err.message)));
      resolve(stdout);
    });
  });
}

// Applies the given tag to the app rooted at appDir (defaults to this file's
// grandparent, i.e. the running installation). Never touches node_modules or
// the user config in ~/.config: only src/ and package.json are replaced.
// onProgress (optional) is called with 'downloading' before the download and
// 'installing' right before the files are replaced, so a caller can report
// the stage (e.g. to Home Assistant).
async function applyUpdate(tag, appDir, log, onProgress) {
  log = log || (() => {});
  appDir = appDir || path.join(__dirname, '..');
  const progress = typeof onProgress === 'function' ? onProgress : () => {};
  if (!/^v?[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) throw new Error('invalid tag: ' + tag);
  const vtag = tag.startsWith('v') ? tag : 'v' + tag;

  const workDir = path.join(appDir, 'updates');
  fs.mkdirSync(workDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 17);

  // 1. Download the tag source tarball (public repo, no token needed)
  const tarball = path.join(workDir, vtag + '.tar.gz');
  progress('downloading');
  log('[Updater] downloading ' + vtag + '...');
  await downloadToFile('https://github.com/' + REPO + '/archive/refs/tags/' + vtag + '.tar.gz', tarball);

  // 2. Extract and sanity-check
  const extractDir = path.join(workDir, 'extract-' + vtag);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  await run('tar', ['-xzf', tarball, '-C', extractDir]);
  // GitHub names the root folder <repo>-<version> WITHOUT the owner — find it
  // dynamically instead of guessing the exact name.
  const srcDir = path.join(extractDir, (fs.readdirSync(extractDir).find((e) =>
    fs.existsSync(path.join(extractDir, e, 'src', 'main.js')) &&
    fs.existsSync(path.join(extractDir, e, 'package.json'))
  ) || ''));
  if (!srcDir.endsWith(path.sep) && !fs.existsSync(path.join(srcDir, 'package.json'))) {
    throw new Error('extracted tarball does not look like a companion release');
  }

  // 3. Backup current src/ and package.json
  if (fs.existsSync(path.join(appDir, 'src'))) {
    await run('cp', ['-a', path.join(appDir, 'src'), path.join(appDir, 'src.bak-' + stamp)]);
    await run('cp', ['-a', path.join(appDir, 'package.json'), path.join(appDir, 'package.json.bak-' + stamp)]);
  }

  progress('installing');
  // 4. Replace src/ and package.json atomically-ish: move old aside, copy new
  const oldSrc = path.join(workDir, 'prev-src-' + stamp);
  fs.rmSync(oldSrc, { recursive: true, force: true });
  if (fs.existsSync(path.join(appDir, 'src'))) {
    fs.renameSync(path.join(appDir, 'src'), oldSrc);
  }
  await run('cp', ['-a', path.join(srcDir, 'src'), path.join(appDir, 'src')]);
  await run('cp', [path.join(srcDir, 'package.json'), path.join(appDir, 'package.json')]);

  // 5. Syntax-check the new main.js before declaring success
  await run('node', ['--check', path.join(appDir, 'src', 'main.js')]);

  // 6. Housekeeping: drop old extract dirs and tarballs, and backups older
  // than 7 days, so repeated self-updates never fill the SD card.
  try {
    const cutoff = Date.now() - 7 * 86400000;
    for (const f of fs.readdirSync(workDir)) {
      const p = path.join(workDir, f);
      try {
        const st = fs.statSync(p);
        if (f.startsWith('extract-')) fs.rmSync(p, { recursive: true, force: true });
        else if (f.endsWith('.tar.gz') && st.mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) {}
    }
    for (const f of fs.readdirSync(appDir)) {
      if (f.startsWith('src.bak-') || f.startsWith('package.json.bak-')) {
        const p = path.join(appDir, f);
        try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
      }
    }
  } catch (_) {}

  log('[Updater] applied ' + vtag + ' (backup: src.bak-' + stamp + ')');
  return { ok: true, tag: vtag, backup: 'src.bak-' + stamp };
}

// ── Update status for Home Assistant ──────────────────────────────────
// Pure helpers (no Electron, no I/O) so they can be unit-tested with node.

const UPDATE_STATES = ['unknown', 'up_to_date', 'available', 'downloading', 'installing', 'restart_required', 'restarting', 'error'];

// How this installation comes back after an update (same rules as the
// restart strategy in main.js).
function restartMode(env) {
  env = env || process.env;
  if (env.COMPANION_KIOSK === '1') return 'manual';
  if (env.INVOCATION_ID) return 'systemd';
  return 'auto';
}

function tagInfo(tag) {
  const s = String(tag || '');
  const vtag = s.startsWith('v') ? s : 'v' + s;
  return { tag: vtag, name: vtag, url: 'https://github.com/' + REPO + '/releases/tag/' + vtag };
}

// Accepts only a plain version tag ('v4.5.3' or '4.5.3'); anything else → null.
function sanitizeTag(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^v?(\d+\.\d+\.\d+)$/);
  return m ? m[1] : null;
}

// Status after a check against the latest tag. 'restart_required' is kept:
// the running code is still the old one until the panel is restarted, so a
// new check would wrongly report 'available' again. Busy states are kept
// for the same reason (an update is in flight).
function statusAfterCheck(status, current, latest) {
  const next = Object.assign({}, status, {
    latest: latest ? { tag: latest.tag, name: latest.name || latest.tag, url: latest.url } : null,
    lastCheck: new Date().toISOString(),
    error: null,
  });
  if (!next.busy && next.state !== 'restart_required') {
    next.state = (latest && isNewer(latest.tag, current)) ? 'available' : 'up_to_date';
  }
  return next;
}

// The two entities published on the companion's HA device:
//   sensor        update_state      state + attributes
//   binary_sensor update_available  on = a newer tag exists
// Payload keys are limited to what mobile_app accepts in register_sensor
// and update_sensor_states (unique_id, state, type, name, icon,
// device_class, attributes).
function statusSensors(status, currentVersion) {
  const installed = 'v' + String(currentVersion).replace(/^v/, '');
  const latestTag = status.latest ? status.latest.tag : null;
  const state = UPDATE_STATES.includes(status.state) ? status.state : 'unknown';
  const attributes = {
    installed_version: installed,
    latest_version: latestTag || 'unknown',
    restart_mode: restartMode(),
  };
  if (status.latest && status.latest.url) attributes.release_url = status.latest.url;
  if (status.lastCheck) attributes.last_check = status.lastCheck;
  if (status.source) attributes.source = status.source;
  if (status.startedAt) attributes.started_at = status.startedAt;
  if (status.error) attributes.error = String(status.error).slice(0, 200);
  return [
    { unique_id: 'update_state', state: state, type: 'sensor', name: 'Update State', icon: 'mdi:package-up', attributes: attributes },
    // boolean: mobile_app binary_sensor entities treat any truthy string as ON
    { unique_id: 'update_available', state: !!(latestTag && isNewer(latestTag, currentVersion)), type: 'binary_sensor', name: 'Update Available', icon: 'mdi:update', device_class: 'update' },
  ];
}

module.exports = { fetchLatestStable, isNewer, applyUpdate, httpsGet, REPO, UPDATE_STATES, restartMode, tagInfo, sanitizeTag, statusAfterCheck, statusSensors };
