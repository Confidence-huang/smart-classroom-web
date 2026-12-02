// HTTPS reports are independent of the MQTT connection and its live device state.
const Ajv = require('ajv/dist/2020');
const reportSchema = require('../../contracts/diag-report.schema.json');

const validReport = new Ajv({ strict: true }).compile(reportSchema);
const deviceToken = /^[A-Za-z0-9_-]{32,128}$/;
const logLevels = new Set(['quiet', 'normal']);

function validConfiguration(value) {
  return value && Object.keys(value).length === 3 &&
    Number.isInteger(value.version) && value.version >= 1 && value.version <= 0xffffffff &&
    logLevels.has(value.log_level) && Number.isInteger(value.diag_interval_s) &&
    value.diag_interval_s >= 12 && value.diag_interval_s <= 120;
}

function deviceDiagnostics(config, matchesSecret) {
  const entries = config.device_diagnostics ?? {};
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('INVALID_DEVICE_DIAGNOSTICS');
  const credentials = new Map();
  const usedTokens = new Set([config.viewer_password, config.monitor?.token, config.mqtt.password]);
  for (const [id, entry] of Object.entries(entries)) {
    // Broker, monitor, and viewer credentials have separate trust boundaries.
    if (!config.mqtt.devices.includes(id) || !entry || typeof entry.token !== 'string' ||
        !deviceToken.test(entry.token) || usedTokens.has(entry.token) ||
        (entry.configuration !== undefined && !validConfiguration(entry.configuration))) {
      throw Error('INVALID_DEVICE_DIAGNOSTICS');
    }
    usedTokens.add(entry.token);
    credentials.set(id, entry);
  }

  const history = new Map();      // One latest report per enrolled device, plus eight observed boots.
  const lastAccepted = new Map(); // Only valid reports consume the upload interval.
  return {
    enabled: credentials.size > 0,
    authenticate(id, authorization) {
      const entry = credentials.get(id);
      return Boolean(entry && matchesSecret(authorization ?? '', `Bearer ${entry.token}`));
    },
    accept(id, report, now = Date.now()) {
      if (!validReport(report) || id !== report.device_id ||
          (report.config_seen_version ?? report.config_version) < report.config_version) throw Error('INVALID_DIAG_REPORT');
      if (now - (lastAccepted.get(id) ?? -Infinity) < 2_000) throw Error('DIAG_RATE_LIMIT');
      const observed = history.get(id)?.boots ?? [];
      const received_at = new Date(now).toISOString();
      // Repeated reports from the same boot refresh the snapshot without duplicating the reset entry.
      const boots = observed.some(boot => boot.boot_id === report.boot_id) ? observed :
        [{ boot_id: report.boot_id, reset: report.reset, received_at }, ...observed].slice(0, 8);
      history.set(id, { ...report, received_at, boots });
      lastAccepted.set(id, now);
      const next = credentials.get(id).configuration;
      // Return the previous values under a new version to perform a deliberate remote rollback.
      return next?.version > (report.config_seen_version ?? report.config_version) ? {
        version: next.version, log_level: next.log_level, diag_interval_s: next.diag_interval_s,
      } : null;
    },
    view() { return [...history.values()]; },
  };
}

module.exports = { deviceDiagnostics };
