const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Cloud, validate } = require('../../cloud/src/core.cjs');
const fixture = require('../../contracts/examples/telemetry_normal.json');
const applied = require('../../contracts/examples/ack_applied.json');
function setup({ clockOffset = 0 } = {}) {
  let now = 1000000;
  const events = [];
  const c = new Cloud({ devices: ['ev001'], simulated: ['ev001'], now: () => now,
    utc: () => Math.floor(now / 1000) + clockOffset, log: e => events.push(e) });
  const send = (kind, data, retain = false) => c.ingest(`ecovision/ev001/${kind}`, JSON.stringify(data), retain);
  const telemetry = { ...fixture, seq: 1, ts: 1000 };
  c.setConnected(true);
  send('telemetry', telemetry);
  const command = intent => c.command('ev001', intent, telemetry);
  return { c, events, send, telemetry, command, advance: ms => { now += ms; } };
}
test('cloud state implementation exists', () => assert.equal(typeof Cloud, 'function'));
test('offline events retain original time, dedup retries and never refresh control', () => {
  const { c, send, telemetry, advance } = setup();
  const first = { v:'1.0.0', device_id:'ev001', boot_id:telemetry.boot_id, seq:1, kind:'B1_LOCK',
    uptime_ms:4500, time_valid:true, ts_utc:1000, dropped_total:0 };
  advance(16000);
  assert.equal(send('events',first),true);
  assert.equal(send('events',first),true);
  assert.equal(send('events',{...first,seq:2},true),false);
  assert.equal(send('events',{...first,seq:2,device_id:'ev-other'}),false);
  assert.equal(send('events',{...first,seq:2,time_valid:false}),false);
  assert.equal(send('events',{...first,seq:2,kind:'SENSOR_RECOVER'}),false);
  assert.equal(send('events',{...first,seq:2,kind:'LOCAL_OUTPUT_CHANGE',fan_level:6,led_out:0}),false);
  assert.equal(send('events',{...first,seq:2,kind:'LOCAL_OUTPUT_CHANGE',fan_level:5,led_out:0}),true);
  assert.equal(send('events',{...first,seq:3,kind:'SENSOR_RECOVER',sensor:'AHT20',ts_utc:null,time_valid:false}),true);
  assert.equal(send('events',{...first,seq:4,ts_utc:999}),true);
  assert.deepEqual(c.eventsView().map(e=>e.seq),[2,1,4,3]);
  assert.equal(c.eventsView()[0].source,'offline_backfill');
  assert.equal(c.view().devices[0].connection,'STALE');
  for(let seq=5;seq<=105;seq++) assert.equal(send('events',{...first,seq,ts_utc:2000+seq}),true);
  assert.equal(c.eventsView().length,100);
  assert.equal(c.eventsView()[0].seq,105);
  assert.equal(c.eventsView().at(-1).seq,6);
});
test('fresh telemetry enables control; duplicate does not refresh 15s deadline', () => {
  const { c, command, send, telemetry, advance } = setup();
  assert.equal(c.view().devices[0].can_control, true);
  advance(14000); send('telemetry', telemetry); advance(1000);
  assert.equal(c.view().devices[0].connection, 'STALE');
  assert.throws(() => command({ mode: 'AUTO' }), /CONTROL_DISABLED/);
});
test('command is PENDING, bound to current session and default TTL/lease', () => {
  const { c, command, telemetry } = setup();
  const cmd = command({ mode: 'REMOTE', fan_out: 1, led_out: 0 });
  assert.equal(cmd.boot_id, telemetry.boot_id); assert.equal(cmd.control_epoch, telemetry.control_epoch);
  assert.equal(cmd.ttl_s, 15); assert.equal(cmd.hold_s, 120);
  assert.equal(c.view().commands[0].state, 'PENDING');
  assert.equal(c.view().commands[0].ack_remaining_ms, 10000);
  assert.equal(c.view().devices[0].telemetry.mode, telemetry.mode);
});
test('levels require capable telemetry and an applied ACK must confirm the exact level', () => {
  const { c, command, send, telemetry } = setup();
  const intent = { mode: 'REMOTE', fan_out: 1, led_out: 1, fan_level: 5 };
  assert.throws(() => command(intent), /FAN_LEVEL_UNAVAILABLE/);
  assert.equal(send('telemetry', { ...telemetry, seq: 2, fan_out: 1, fan_level: 2 }), false);
  assert.equal(send('telemetry', { ...telemetry, v: '1.1.0', seq: 2, fan_out: 1, fan_level: 2 }), true);
  assert.throws(() => command({ ...intent, fan_level: 6 }), /SCHEMA/);
  assert.throws(() => command({ ...intent, fan_out: 0 }), /SCHEMA/);
  const cmd = command(intent);
  assert.equal(cmd.v, '1.1.0');
  const legacyAck = { ...applied, cmd_id: cmd.cmd_id, boot_id: telemetry.boot_id };
  assert.equal(send('ack', legacyAck), false);
  const ack = { ...legacyAck, v: '1.1.0', fan_out: 1 };
  assert.equal(send('ack', { ...ack, fan_level: 4 }), false);
  assert.equal(c.view().commands[0].state, 'PENDING');
  assert.equal(send('ack', { ...ack, fan_level: 5 }), true);
  assert.equal(c.view().commands[0].state, 'APPLIED');

  const auto = command({ mode: 'AUTO' });
  assert.equal(auto.v, '1.1.0');
  assert.equal(auto.fan_level, undefined);
  assert.throws(() => validate('command', JSON.stringify({ ...cmd, fan_level: undefined })), /SCHEMA/);

  // Reprovisioning a device to binary mode starts a new boot with exact v1.0 telemetry.
  const rollback = { ...telemetry, boot_id: 'abcdef12' };
  assert.equal(send('telemetry', rollback), true);
  assert.throws(() => c.command('ev001', intent, rollback), /FAN_LEVEL_UNAVAILABLE/);
  const binary = c.command('ev001', { mode: 'REMOTE', fan_out: 1, led_out: 1 }, rollback);
  assert.equal(binary.v, '1.0.0');
  assert.equal(binary.fan_level, undefined);
  assert.equal(send('ack', { ...legacyAck, cmd_id: binary.cmd_id, boot_id: rollback.boot_id }), true);
});
test('a fresh device clock two seconds behind the cloud does not produce a future command', () => {
  const { command, telemetry, advance } = setup({ clockOffset: 2 });
  advance(4200);
  const auto = command({ mode: 'AUTO' });
  assert.equal(auto.issued_at, telemetry.ts + 4);
  assert.equal(auto.ttl_s, 15);
});
test('large clock divergence blocks sending until fresh, aligned telemetry arrives', () => {
  const { c, command, send, telemetry } = setup({ clockOffset: 60 });
  assert.throws(() => command({ mode: 'AUTO' }), /CLOCK_SKEW/);
  assert.equal(c.view().commands.length, 0);
  send('telemetry', { ...telemetry, seq: 2, ts: telemetry.ts + 60 });
  assert.equal(command({ mode: 'AUTO' }).issued_at, telemetry.ts + 60);
});
test('ACK confirms history only; wrong boot/unrelated ID cannot confirm', () => {
  const { c, command, send, telemetry } = setup();
  const cmd = command({ mode: 'REMOTE', fan_out: 1, led_out: 1 });
  const ack = { ...applied, cmd_id: cmd.cmd_id, boot_id: telemetry.boot_id };
  send('ack', { ...ack, boot_id: 'ffffffff' });
  assert.equal(c.view().commands[0].state, 'PENDING');
  send('ack', ack);
  assert.equal(c.view().commands[0].state, 'APPLIED');
  assert.deepEqual(c.view().devices[0].telemetry, { ...telemetry, device_moved: false, imu_valid: false });
});
test('device state keeps tamper flags independent and accepts missing flags on all telemetry revisions', () => {
  const { c, send, telemetry } = setup();
  const revisions = [
    {},
    { v: '1.1.0', fan_level: 1 },
    { v: '1.2.0', fan_level: 1 },
    { v: '1.3.0', fan_level: 1, ac_on: false, ac_temp_c: 26, ac_mode: 'COOL' },
  ];
  let seq = telemetry.seq;
  for (const revision of revisions) {
    for (const moved of [true, false, undefined]) {
      const payload = { ...telemetry, ...revision, seq: ++seq, device_moved: moved, imu_valid: moved === false ? true : undefined };
      assert.equal(send('telemetry', payload), true);
      const latest = c.view().devices[0].telemetry;
      assert.equal(latest.device_moved, moved ?? false);
      assert.equal(latest.imu_valid, moved === false);
      assert.deepEqual(latest.faults, telemetry.faults);
    }
  }
  assert.equal(send('telemetry', { ...telemetry, seq: ++seq, device_moved: 'true' }), false);
});
test('10 seconds without ACK means unknown; late ACK updates history', () => {
  const { c, command, send, advance } = setup();
  const cmd = command({ mode: 'AUTO' }); advance(10000);
  assert.equal(c.view().commands[0].state, 'TIMEOUT');
  send('ack', { ...applied, cmd_id: cmd.cmd_id, mode: 'AUTO', hold_remaining_s: 0 });
  assert.equal(c.view().commands[0].state, 'APPLIED');
  assert.equal(c.view().commands[0].late, true);
});
test('reject unknown keys, duplicate JSON keys, oversized, retained telemetry and semantic invalidity', () => {
  const { c, send, telemetry } = setup();
  assert.equal(send('telemetry', { ...telemetry, seq: 2, extra: 1 }), false);
  assert.equal(c.ingest('ecovision/ev001/telemetry', JSON.stringify(telemetry).replace('"seq":1', '"seq":1,"seq":2')), false);
  assert.equal(c.ingest('ecovision/ev001/telemetry', ' '.repeat(2049)), false);
  assert.equal(send('telemetry', { ...telemetry, seq: 2 }, true), false);
  assert.equal(send('telemetry', { ...telemetry, seq: 2, count: null, vision_valid: true }), false);
  assert.equal(send('telemetry', { ...telemetry, seq: 2, time_valid: false }), false);
});
test('modulo sequence wraps, old boot telemetry/status cannot roll back current state', () => {
  const { c, send, telemetry } = setup();
  const next = { ...telemetry, boot_id: 'abcdef12', seq: 4294967295 };
  assert.equal(send('telemetry', next), true);
  assert.equal(send('telemetry', { ...next, seq: 0 }), true);
  assert.equal(send('telemetry', { ...next, seq: 4294967294 }), false);
  assert.equal(send('telemetry', { ...telemetry, seq: 2 }), false);
  assert.equal(send('status', { v: '1.0.0', device_id: 'ev001', boot_id: telemetry.boot_id, seq: 9, state: 'offline', reason: 'lwt', ts: null }, true), false);
  assert.equal(c.view().devices[0].connection, 'ONLINE');
});
test('status sequence protects reconnect and offline disables control', () => {
  const { c, send, telemetry } = setup();
  const s = { v: '1.0.0', device_id: 'ev001', boot_id: telemetry.boot_id, seq: 3, state: 'online', reason: 'connected', ts: null };
  send('status', s, true); send('status', { ...s, seq: 2, state: 'offline', reason: 'lwt' }, true);
  assert.equal(c.view().devices[0].can_control, true);
  send('status', { ...s, seq: 4, state: 'offline', reason: 'lwt' }, true);
  assert.equal(c.view().devices[0].can_control, false);
});
test('LOCAL_OFF, untrusted time, transport loss and non-ONLINE snapshots disable control', () => {
  for (const patch of [{ mode: 'LOCAL_OFF', hold_remaining_s: 0 }, { ts: null, time_valid: false }, { net_state: 'OFFLINE', faults: ['NET_OFFLINE'] }]) {
    const { c, send, telemetry } = setup(); send('telemetry', { ...telemetry, ...patch, seq: 2 });
    assert.equal(c.view().devices[0].can_control, false);
  }
  const { c } = setup(); c.setConnected(false); assert.equal(c.view().devices[0].can_control, false);
});
test('rejections are recorded on every delivery and cannot erase a successful ACK', () => {
  const { c, command, send } = setup(); const cmd = command({ mode: 'AUTO' });
  const a = { ...applied, cmd_id: cmd.cmd_id, mode: 'AUTO', hold_remaining_s: 0 };
  send('ack', { ...a, status: 'REJECTED', reason: 'BUSY' }); send('ack', { ...a, status: 'REJECTED', reason: 'BUSY' });
  assert.equal(c.view().commands[0].acks.length, 2);
  send('ack', a); send('ack', { ...a, status: 'REJECTED', reason: 'EXPIRED' });
  assert.equal(c.view().commands[0].state, 'APPLIED');
});

test('rejects the old operator context after B1 release or reboot, including AUTO', () => {
  const { c, send, telemetry } = setup();
  const manual = { mode: 'REMOTE', fan_out: 1, led_out: 0 };
  const auto = { mode: 'AUTO' };
  assert.throws(() => c.command('ev001', manual), /STALE_CONTROL_CONTEXT/);

  send('telemetry', { ...telemetry, seq: 2, mode: 'LOCAL_OFF', control_epoch: 1 });
  const released = { ...telemetry, seq: 3, mode: 'AUTO', control_epoch: 2 };
  assert.equal(send('telemetry', released), true);
  assert.throws(() => c.command('ev001', manual, telemetry), /STALE_CONTROL_CONTEXT/);
  assert.throws(() => c.command('ev001', auto, telemetry), /STALE_CONTROL_CONTEXT/);

  const rebooted = { ...released, seq: 0, boot_id: 'abcdef12' };
  assert.equal(send('telemetry', rebooted), true);
  assert.throws(() => c.command('ev001', manual, released), /STALE_CONTROL_CONTEXT/);
  assert.throws(() => c.command('ev001', auto, released), /STALE_CONTROL_CONTEXT/);
  assert.equal(c.view().commands.length, 0);
  assert.equal(c.command('ev001', auto, rebooted).boot_id, rebooted.boot_id);
});

test('demo AC commands require capability and match the module acknowledgement', () => {
  const { c, command, send, telemetry } = setup();
  assert.throws(() => command({ ac_temp_c: 26 }), /AC_UNAVAILABLE/);
  const capable = { ...telemetry, v: '1.2.0', seq: 2, fan_out: 1, fan_level: 2 };
  assert.equal(send('telemetry', capable), true);
  assert.equal(c.view().devices[0].ac_control_available, true);
  assert.throws(() => command({ ac_temp_c: 15 }), /SCHEMA/);
  assert.throws(() => command({ ac_temp_c: 31 }), /SCHEMA/);
  assert.throws(() => command({ ac_temp_c: 24.5 }), /SCHEMA/);
  assert.throws(() => command({ ac_temp_c: 26, fan_level: 3 }), /INTENT/);
  const on = command({ ac_temp_c: 16 });
  assert.equal(on.v, '1.2.0');
  assert.equal(on.fan_out, undefined);
  assert.equal(command({ mode: 'REMOTE', fan_out: 1, led_out: 0, fan_level: 5 }).v, '1.1.0');
  const reply = { v: on.v, device_id: on.device_id, cmd_id: on.cmd_id, boot_id: on.boot_id, control_epoch: on.control_epoch,
    status: 'AC_ACCEPTED', reason: 'OK', received_at: 1000, uptime_ms: 1, ac_temp_c: 16 };
  assert.equal(send('ack', { ...reply, ac_temp_c: 30 }), false);
  assert.equal(send('ack', { ...reply, status: 'APPLIED' }), false);
  assert.equal(send('ack', reply), true);
  assert.equal(c.view().commands.find(r => r.command.cmd_id === on.cmd_id).state, 'AC_ACCEPTED');
  const off = command({ ac_temp_c: 0 });
  assert.equal(send('ack', { ...reply, cmd_id: off.cmd_id, ac_temp_c: 0, status: 'AC_UNKNOWN', reason: 'AC_UNCONFIRMED' }), true);
  assert.equal(c.view().commands[0].state, 'AC_UNKNOWN');
  assert.equal(send('telemetry', { ...capable, seq: 3, mode: 'LOCAL_OFF', fan_out: 0, fan_level: 0, led_out: 0 }), true);
  assert.throws(() => command({ ac_temp_c: 26 }), /CONTROL_DISABLED/);
});

test('v1.3.0 AC telemetry and COOL/HEAT mode commands validate and match ACK', () => {
  const { c, command, send, telemetry } = setup();
  const capable13 = {
    ...telemetry, v: '1.3.0', seq: 2, fan_out: 1, fan_level: 2,
    ac_on: true, ac_temp_c: 26, ac_mode: 'COOL'
  };
  assert.equal(send('telemetry', capable13), true);
  assert.equal(c.view().devices[0].ac_control_available, true);
  assert.equal(c.view().devices[0].ac_mode_available, true);

  const heatCmd = command({ ac_mode: 'HEAT' });
  assert.equal(heatCmd.v, '1.3.0');
  assert.equal(heatCmd.ac_mode, 'HEAT');
  assert.equal(heatCmd.ac_temp_c, undefined);
  const heatReply = {
    v: '1.3.0', device_id: heatCmd.device_id, cmd_id: heatCmd.cmd_id,
    boot_id: heatCmd.boot_id, control_epoch: heatCmd.control_epoch,
    status: 'AC_ACCEPTED', reason: 'OK', received_at: 1000, uptime_ms: 1, ac_mode: 'HEAT'
  };
  assert.equal(send('ack', { ...heatReply, ac_mode: 'COOL' }), false);
  assert.equal(send('ack', heatReply), true);
  assert.equal(c.view().commands[0].state, 'AC_ACCEPTED');
});
