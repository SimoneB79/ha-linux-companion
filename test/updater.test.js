// Unit tests for the pure helpers of src/updater.js (no Electron, no network).
// Run: node test/updater.test.js
const assert = require('assert');
const u = require('../src/updater');

let n = 0;
function ok(name, fn) { fn(); n++; console.log('ok ' + n + ' - ' + name); }
const base = () => ({ state: 'unknown', latest: null, lastCheck: null, source: null, startedAt: null, error: null, busy: false });

ok('isNewer compares numerically', () => {
  assert.strictEqual(u.isNewer('v4.5.3', '4.5.2'), true);
  assert.strictEqual(u.isNewer('v4.5.2', 'v4.5.2'), false);
  assert.strictEqual(u.isNewer('v4.10.0', 'v4.9.9'), true);
});

ok('restartMode follows the restart strategy', () => {
  assert.strictEqual(u.restartMode({ COMPANION_KIOSK: '1', INVOCATION_ID: 'x' }), 'manual');
  assert.strictEqual(u.restartMode({ INVOCATION_ID: 'x' }), 'systemd');
  assert.strictEqual(u.restartMode({}), 'auto');
});

ok('sanitizeTag accepts plain versions only', () => {
  assert.strictEqual(u.sanitizeTag('v4.5.3'), '4.5.3');
  assert.strictEqual(u.sanitizeTag(' 4.5.10 '), '4.5.10');
  assert.strictEqual(u.sanitizeTag('main'), null);
  assert.strictEqual(u.sanitizeTag(undefined), null);
});

ok('tagInfo builds the release link', () => {
  assert.deepStrictEqual(u.tagInfo('4.5.3'), { tag: 'v4.5.3', name: 'v4.5.3', url: 'https://github.com/' + u.REPO + '/releases/tag/v4.5.3' });
});

ok('statusAfterCheck: newer tag -> available, same tag -> up_to_date', () => {
  const latest = u.tagInfo('4.5.3');
  assert.strictEqual(u.statusAfterCheck(base(), '4.5.2', latest).state, 'available');
  assert.strictEqual(u.statusAfterCheck(base(), '4.5.3', latest).state, 'up_to_date');
  assert.strictEqual(u.statusAfterCheck(base(), '4.5.2', null).state, 'up_to_date');
});

ok('statusAfterCheck keeps restart_required and busy states, but refreshes latest', () => {
  const latest = u.tagInfo('4.5.3');
  const waiting = Object.assign(base(), { state: 'restart_required', error: 'x' });
  const out = u.statusAfterCheck(waiting, '4.5.2', latest);
  assert.strictEqual(out.state, 'restart_required');
  assert.strictEqual(out.latest.tag, 'v4.5.3');
  assert.ok(out.lastCheck);
  assert.strictEqual(out.error, null);
  const busy = Object.assign(base(), { state: 'downloading', busy: true });
  assert.strictEqual(u.statusAfterCheck(busy, '4.5.2', latest).state, 'downloading');
});

ok('statusSensors publishes only keys mobile_app accepts', () => {
  const allowed = ['unique_id', 'state', 'type', 'name', 'icon', 'device_class', 'attributes'];
  const s0 = u.statusSensors(base(), '4.5.2');
  assert.deepStrictEqual(s0.map(s => s.unique_id + ':' + s.type), ['update_state:sensor', 'update_available:binary_sensor']);
  assert.strictEqual(s0[0].state, 'unknown');
  assert.strictEqual(s0[0].attributes.installed_version, 'v4.5.2');
  assert.strictEqual(s0[0].attributes.latest_version, 'unknown');
  assert.strictEqual(typeof s0[1].state, 'boolean');
  assert.strictEqual(s0[1].state, false);
  for (const s of s0) for (const k of Object.keys(s)) assert.ok(allowed.includes(k), 'unexpected key ' + k);

  const s1 = u.statusSensors(Object.assign(base(), { state: 'available', latest: u.tagInfo('4.5.3'), source: 'ha' }), '4.5.2');
  assert.strictEqual(s1[0].state, 'available');
  assert.strictEqual(s1[0].attributes.latest_version, 'v4.5.3');
  assert.strictEqual(s1[0].attributes.source, 'ha');
  assert.ok(String(s1[0].attributes.release_url).startsWith('https://github.com/'));
  assert.strictEqual(s1[1].state, true);

  const s2 = u.statusSensors(Object.assign(base(), { state: 'nonsense', error: 'boom' }), '4.5.2');
  assert.strictEqual(s2[0].state, 'unknown');
  assert.strictEqual(s2[0].attributes.error, 'boom');
  assert.doesNotThrow(() => JSON.stringify(s2));
});

console.log('\n' + n + ' tests passed');
