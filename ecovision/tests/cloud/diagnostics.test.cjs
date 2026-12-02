const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { rootCertificates } = require('node:tls');
const { test } = require('node:test');
const { startServer } = require('../../cloud/src/server.cjs');

test('device diagnostics work with the MQTT broker offline', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-diag-'));
  const ca = path.join(dir, 'ca.pem');
  fs.writeFileSync(ca, rootCertificates[0]);
  const token = randomBytes(32).toString('hex');
  const other = randomBytes(32).toString('hex');
  const password = randomBytes(32).toString('hex');
  const configuration = { version: 3, log_level: 'quiet', diag_interval_s: 30 };
  const app = await startServer({
    port: 0, runtime: path.join(dir, 'runtime'), viewer_user: 'operator', viewer_password: password,
    mqtt: { url: 'mqtts://127.0.0.1:1', ca, devices: ['unit1', 'unit2'] },
    device_diagnostics: { unit1: { token, configuration }, unit2: { token: other, configuration } },
  });
  t.after(async () => { await app.stop(); fs.rmSync(dir, { recursive: true }); });
  const base = `http://127.0.0.1:${app.port}`;
  const report = {
    v: '1.0.0', device_id: 'unit1', boot_id: '01234567', uptime_ms: 15_000, reset: 'POWER',
    sensor_errors: { aht20: 1, vision: 0 }, config_version: 0,
    timeline: [{ reason: 'BOOT', event: 'LTE_REG', dt_ms: 2_500 }],
  };
  const headers = { 'X-Device-ID': 'unit1', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const submit = (body, extra = {}) => fetch(`${base}/api/device/diag-report`, {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  });

  assert.equal((await submit(report, { Authorization: '' })).status, 401);
  assert.equal((await submit(report, { 'X-Device-ID': 'unit2' })).status, 401);
  assert.equal((await submit({ ...report, device_id: 'unit2' })).status, 400);
  assert.equal((await submit({ ...report, password: 'unexpected' })).status, 400);
  assert.equal((await submit({ ...report, config_version: 3, config_seen_version: 2 })).status, 400);
  assert.equal((await submit({ blob: 'a'.repeat(2_100) })).status, 413);
  const response = await submit(report);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), configuration);
  assert.equal((await submit(report)).status, 429);
  assert.equal(app.bridge.cloud.connected, false);

  assert.equal((await fetch(`${base}/api/diagnostics`, { headers })).status, 401);
  const viewer = 'Basic ' + Buffer.from(`operator:${password}`).toString('base64');
  const result = await fetch(`${base}/api/diagnostics`, { headers: { Authorization: viewer } });
  const { reports } = await result.json();
  assert.equal(reports[0].boot_id, report.boot_id);
  assert.equal(reports[0].boots.length, 1);
  assert.deepEqual(reports[0].timeline, report.timeline);
  assert.equal(JSON.stringify(reports).includes(token), false);
  const current = await submit({ ...report, device_id: 'unit2', config_version: 0, config_seen_version: 3 }, {
    'X-Device-ID': 'unit2', Authorization: `Bearer ${other}`,
  });
  assert.equal(current.status, 204);
});
