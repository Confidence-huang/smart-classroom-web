const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {createRequire}=require('node:module');
const dep=createRequire(path.resolve(__dirname,'../../cloud/package.json'));
const mqtt=dep('mqtt');
const {testBroker}=require('../../cloud/src/test-broker.cjs');
const {Bridge}=require('../../cloud/src/bridge.cjs');
const {simulator}=require('../../cloud/src/sim-device.cjs');
const {startServer}=require('../../cloud/src/server.cjs');
const {randomBytes}=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=8000) {const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await delay(25);}assert.fail('condition timed out');}
test('TLS MQTT telemetry, independent identity ACL, Node-RED HTTP/socket authentication, PENDING and real ACK', {timeout:30000}, async t=>{
  const cleanups=[];t.after(async()=>{for(const close of cleanups.reverse())await close();});
  const runtimeRoot=path.resolve(__dirname,'../../cloud/.runtime');
  fs.mkdirSync(runtimeRoot,{recursive:true});
  const dir=fs.mkdtempSync(path.join(runtimeRoot,'test-'));
  const cert=await dep('selfsigned').generate([{name:'commonName',value:'localhost'}],{keySize:2048,extensions:[{name:'subjectAltName',altNames:[{type:2,value:'localhost'},{type:7,ip:'127.0.0.1'}]}]});
  const ca=path.join(dir,'ca.pem');fs.writeFileSync(ca,cert.cert);
  const secret=()=>randomBytes(24).toString('hex');
  const cloudPassword=secret(),devicePassword=secret(),samplePassword=secret();
  const historicalTopic='ecovision/sim002/cmd';
  const historicalMarker=Buffer.from('migration-fixture-not-a-command');
  const broker=await testBroker({key:cert.private,cert:cert.cert,retained:[{
    cmd:'publish',topic:historicalTopic,payload:historicalMarker,qos:1,retain:true
  }],identities:{
    cloud:{role:'cloud',devices:['sim001','sim002'],password:cloudPassword,events_wildcard:true},
    sim001:{role:'device',devices:['sim001'],password:devicePassword},
    sim002:{role:'device',devices:['sim002'],password:samplePassword}}});
  cleanups.push(()=>broker.close());
  const config={port:0,runtime:path.join(dir,'runtime'),viewer_user:'operator',viewer_password:secret(),public_origin:'https://eco.example.invalid',
    monitor:{device_id:'sim001',token:secret()},mqtt:{url:`mqtts://localhost:${broker.port}`,ca,username:'cloud',password:cloudPassword,devices:['sim001','sim002'],simulated:['sim001','sim002']}};
  const app=await startServer(config);cleanups.push(()=>app.stop());
  const device=simulator({url:config.mqtt.url,ca,device_id:'sim001',username:'sim001',password:devicePassword,ack_delay_ms:1500});cleanups.push(()=>device.close());
  await until(()=>app.bridge.cloud.view().devices[0].can_control);
  assert.equal(app.bridge.cloud.view().devices[0].simulated,true);
  const observed=app.bridge.cloud.view().devices[0].telemetry;
  const cmd=app.bridge.command('sim001',{mode:'REMOTE',fan_out:1,fan_level:5,led_out:1},observed);
  assert.equal(app.bridge.cloud.view().commands[0].state,'PENDING');
  await until(()=>app.bridge.cloud.view().commands[0].state==='APPLIED');
  assert.equal(app.bridge.cloud.view().commands[0].acks[0].payload.cmd_id,cmd.cmd_id);
  await until(()=>app.bridge.cloud.view().devices[0].telemetry.mode==='REMOTE');
  const url=`http://127.0.0.1:${app.port}`;
  assert.equal((await fetch(url+'/api/state')).status,401);
  assert.equal((await fetch(url+'/api/events')).status,401);
  assert.equal((await fetch(url+'/dashboard/devices')).status,401);
  const headers={Authorization:'Basic '+Buffer.from(config.viewer_user+':'+config.viewer_password).toString('base64')};
  assert.equal((await fetch(url+'/dashboard/devices',{headers})).status,200);
  assert.equal((await fetch(url+'/flows',{headers})).status,404);
  const state=await (await fetch(url+'/api/state',{headers})).json();
  assert.equal(state.commands[0].state,'APPLIED');
  assert.equal(state.devices[0].telemetry.device_moved,false);
  assert.equal(state.devices[0].telemetry.imu_valid,false);
  assert.equal(state.devices[0].telemetry.tts_muted,undefined);
  const latest = url+'/api/monitor/sim001/latest';
  const monitorHeaders = { Authorization: 'Bearer '+config.monitor.token };
  const sampleConfigPath = path.join(dir,'sample.local.json');
  fs.writeFileSync(sampleConfigPath,JSON.stringify({simulated:true,device_id:'sim002',url:config.mqtt.url,ca,username:'sim002',password:samplePassword}),{mode:0o600});
  const script = path.resolve(__dirname,'../../cloud/scripts/publish-sample.cjs');
  const {stdout} = await promisify(execFile)(process.execPath,[script,sampleConfigPath],{timeout:12000});
  assert.match(stdout,/SIMULATED ecovision\/sim002\/telemetry/);
  await until(()=>app.bridge.cloud.view().devices[1].telemetry?.count===2);
  assert.equal((await fetch(latest)).status,401);
  assert.equal((await fetch(latest,{headers})).status,401);
  assert.equal((await fetch(url+'/api/monitor/sim002/latest',{headers:monitorHeaders})).status,404);
  assert.equal((await fetch(latest,{method:'POST',headers:monitorHeaders})).status,405);
  assert.equal((await fetch(url+'/api/state',{headers:monitorHeaders})).status,401);
  assert.equal((await fetch(url+'/dashboard/devices',{headers:monitorHeaders})).status,401);
  const monitorResponse = await fetch(latest,{headers:monitorHeaders});
  assert.equal(monitorResponse.status,200);
  assert.equal(monitorResponse.headers.get('cache-control'),'no-store');
  const snapshot = await monitorResponse.json();
  assert.equal(snapshot.simulated,true);
  assert.equal(snapshot.connection,'ONLINE');
  assert.equal(snapshot.telemetry.count,2);
  assert.equal(snapshot.telemetry.temp_c,28.5);
  assert.equal(snapshot.telemetry.humidity_pct,45);
  assert.equal(snapshot.telemetry.fan_out,1);
  assert.equal(snapshot.telemetry.fan_level,5);
  assert.equal(snapshot.telemetry.led_out,1);
  assert.equal(snapshot.telemetry.mode,'REMOTE');
  assert.equal(snapshot.can_control,undefined);
  assert.equal(snapshot.commands,undefined);
  const {io}=dep('socket.io-client');
  const denied=io(url,{path:'/dashboard/socket.io',transports:['websocket'],reconnection:false});
  cleanups.push(()=>denied.close());
  await new Promise((resolve,reject)=>{denied.once('connect',()=>reject(Error('unauthenticated socket connected')));denied.once('connect_error',resolve);});
  const foreignSocket=io(url,{path:'/dashboard/socket.io',transports:['websocket'],extraHeaders:{...headers,Origin:'https://other.example.invalid'},reconnection:false});
  cleanups.push(()=>foreignSocket.close());
  await new Promise((resolve,reject)=>{foreignSocket.once('connect',()=>reject(Error('foreign origin socket connected')));foreignSocket.once('connect_error',resolve);});
  const socket=io(url,{path:'/dashboard/socket.io',transports:['websocket'],extraHeaders:{...headers,Origin:config.public_origin},reconnection:false});
  cleanups.push(()=>socket.close());
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
  // Exercise the same authenticated widget event used by the browser to switch the fan off.
  socket.emit('widget-send','eco-widget',{payload:{device_id:'sim001',observed:{boot_id:observed.boot_id,control_epoch:observed.control_epoch},intent:{mode:'REMOTE',fan_out:0,fan_level:0,led_out:0}}});
  await until(()=>app.bridge.cloud.view().commands[0].command.cmd_id!==cmd.cmd_id);
  const off=app.bridge.cloud.view().commands[0];
  assert.equal(off.state,'PENDING');
  assert.equal(off.command.fan_out,0);
  await until(()=>app.bridge.cloud.view().commands[0].state==='APPLIED');
  await until(()=>app.bridge.cloud.view().devices[0].telemetry.fan_out===0);
  const offAck=app.bridge.cloud.view().commands[0].acks[0].payload;
  assert.equal(offAck.cmd_id,off.command.cmd_id);
  assert.equal(offAck.fan_level,0);
  assert.equal(offAck.led_out,0);

  // An isolated AC-capable simulator exercises the same dashboard event and broker topics.
  const acDevice=await mqtt.connectAsync(config.mqtt.url,{ca:cert.cert,username:'sim002',password:samplePassword,
    reconnectPeriod:0,protocolVersion:4,clean:true});
  cleanups.push(()=>acDevice.endAsync(true));
  const [grant]=await acDevice.subscribeAsync('ecovision/sim002/cmd',{qos:1});
  assert.equal(grant.qos,1);
  const acTelemetry={...observed,device_id:'sim002',boot_id:'acdef123',seq:1,control_epoch:0,
    ts:Math.floor(Date.now()/1000),mode:'AUTO',hold_remaining_s:0,v:'1.2.0',device_moved:true,imu_valid:true,tts_muted:true};
  await acDevice.publishAsync('ecovision/sim002/telemetry',JSON.stringify(acTelemetry),{qos:1});
  await until(()=>app.bridge.cloud.view().devices[1].ac_control_available);
  const acState=await (await fetch(url+'/api/state',{headers})).json();
  assert.equal(acState.devices[1].telemetry.device_moved,true);
  const offline = { v:'1.0.0',device_id:'sim002',boot_id:acTelemetry.boot_id,seq:1,kind:'B1_LOCK',
    uptime_ms:400,time_valid:false,ts_utc:null,dropped_total:0 };
  await acDevice.publishAsync('ecovision/sim002/events',JSON.stringify(offline),{qos:1});
  await acDevice.publishAsync('ecovision/sim002/events',JSON.stringify(offline),{qos:1});
  await until(()=>app.bridge.cloud.eventsView().length===1);
  const eventResponse = await fetch(url+'/api/events',{headers});
  assert.equal(eventResponse.status,200);
  assert.equal(eventResponse.headers.get('cache-control'),'no-store');
  const {events:backfill} = await eventResponse.json();
  assert.equal(backfill.length,1);
  assert.equal(backfill[0].kind,'B1_LOCK');
  assert.equal(backfill[0].uptime_ms,400);
  assert.equal(backfill[0].source,'offline_backfill');
  assert.equal(acState.devices[1].telemetry.imu_valid,true);
  assert.equal(acState.devices[1].telemetry.tts_muted,true);
  let remoteAc;
  acDevice.on('message',(topic,bytes,packet)=>{
    if (!packet.retain) remoteAc=JSON.parse(bytes);
  });
  for (const temperature of [23,0]) {
    socket.emit('widget-send','eco-widget',{payload:{device_id:'sim002',
      observed:{boot_id:acTelemetry.boot_id,control_epoch:0},intent:{ac_temp_c:temperature}}});
    await until(()=>remoteAc?.ac_temp_c===temperature);
    assert.equal(remoteAc.fan_out,undefined);
    const ack={v:remoteAc.v,device_id:'sim002',cmd_id:remoteAc.cmd_id,boot_id:remoteAc.boot_id,
      control_epoch:0,status:'AC_ACCEPTED',reason:'OK',received_at:acTelemetry.ts,uptime_ms:1,ac_temp_c:temperature};
    await acDevice.publishAsync('ecovision/sim002/ack',JSON.stringify(ack),{qos:1});
    await until(()=>app.bridge.cloud.view().commands[0].state==='AC_ACCEPTED');
    assert.equal(app.bridge.cloud.view().commands[0].command.ac_temp_c,temperature);
  }

  const other=mqtt.connect(config.mqtt.url,{ca:cert.cert,username:'sim001',password:devicePassword,reconnectPeriod:0,protocolVersion:4,clean:true});other.on('error',()=>{});cleanups.push(()=>other.endAsync(true));
  await new Promise(resolve=>other.once('connect',resolve));
  const granted=await other.subscribeAsync('ecovision/ev002/cmd',{qos:1}).catch(()=>[]);
  assert.ok(!granted.length || granted[0].qos===128);
  const closed=new Promise(resolve=>other.once('close',resolve));
  other.publish('ecovision/ev002/telemetry','{}',{qos:1});await closed;
  const retained=mqtt.connect(config.mqtt.url,{ca:cert.cert,username:'cloud',password:cloudPassword,reconnectPeriod:0});
  retained.on('error',()=>{});
  cleanups.push(()=>retained.endAsync(true));
  await new Promise(resolve=>retained.once('connect',resolve));
  const refusedRetained=new Promise(resolve=>retained.once('close',resolve));
  retained.publish('ecovision/sim001/cmd','{}',{qos:1,retain:true});
  await refusedRetained;

  // Existing stored messages survive ACL changes. Delete the exact entry before reconnecting.
  async function subscribeForRetained() {
    const sub=await mqtt.connectAsync(config.mqtt.url,{ca:cert.cert,username:'sim002',password:samplePassword,
      clientId:'migration-fixture',protocolVersion:4,clean:true,reconnectPeriod:0});
    cleanups.push(()=>sub.endAsync(true));
    const messages=[];
    sub.on('message',(topic,payload,packet)=>{
      if (topic===historicalTopic && packet.retain) messages.push(payload);
    });
    const [grant]=await sub.subscribeAsync(historicalTopic,{qos:1});
    assert.equal(grant.qos,1);
    return {sub,messages};
  }
  const first=await subscribeForRetained();
  await until(()=>first.messages.length===1);
  assert.deepEqual(first.messages,[historicalMarker]);
  await first.sub.endAsync(true);
  await broker.clearRetained(historicalTopic);
  const afterCleanup=await subscribeForRetained();
  await delay(150);
  assert.deepEqual(afterCleanup.messages,[]);

  const wrong=mqtt.connect(config.mqtt.url,{ca:cert.cert,username:'sim001',password:secret(),reconnectPeriod:0});wrong.on('error',()=>{});cleanups.push(()=>wrong.endAsync(true));
  await new Promise((resolve,reject)=>{wrong.once('connect',()=>reject(Error('bad password accepted')));wrong.once('error',resolve);});
  // Verify server certificate validation remains enabled.
  const untrusted=mqtt.connect(config.mqtt.url,{username:'sim001',password:devicePassword,reconnectPeriod:0});untrusted.on('error',()=>{});cleanups.push(()=>untrusted.endAsync(true));
  await new Promise((resolve,reject)=>{untrusted.once('connect',()=>reject(Error('untrusted TLS accepted')));untrusted.once('error',resolve);});
  const logs=fs.readdirSync(path.join(dir,'runtime/events')).map(f=>fs.readFileSync(path.join(dir,'runtime/events',f),'utf8')).join('');
  assert.match(logs,/"type":"command"/);assert.match(logs,/"type":"ack"/);assert.ok(!logs.includes(cloudPassword));assert.ok(!logs.includes(config.monitor.token));
});

test('allow_public_control enables passwordless same-origin /api/state, /api/control and static / while blocking foreign origins', async () => {
  const os = require('node:os');
  const http = require('node:http');
  const { startServer, authorized } = require('../../cloud/src/server.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-public-ctrl-'));
  const staticDir = path.join(dir, 'dist');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>Unified</title>');

  const cfg = { allow_public_control: true, public_origin: 'https://control.example.test', allowed_origins: ['https://smartroom.example.test'] };
  assert.equal(authorized({ headers: { host: '127.0.0.1:1880' } }, cfg), true);
  assert.equal(authorized({ headers: { host: '127.0.0.1:1880', origin: 'https://control.example.test' } }, cfg), true);
  assert.equal(authorized({ headers: { host: '127.0.0.1:1880', origin: 'https://smartroom.example.test' } }, cfg), true);
  assert.equal(authorized({ headers: { host: '127.0.0.1:1880', origin: 'https://evil.example.invalid' } }, cfg), false);

  // Exercise the real upstream Origin check with the allowlist shipped to ECS.
  const { parseAllowedOrigins } = await import('../../../pipeline/http-policy.js');
  const { handleAgentRoute } = await import('../../../pipeline/agent.js');
  const unit = fs.readFileSync(path.resolve(__dirname, '../../../deploy/project51-public-api.service'), 'utf8');
  const allowedOrigins = parseAllowedOrigins(unit.match(/^Environment=CORS_ALLOW_ORIGIN=(.+)$/m)[1]);
  const agent = {
    getStatus: () => ({ enabled: true }),
    ask: async ({ question }) => ({ status: 200, body: { question } }),
  };
  const mockPublic = http.createServer(async (req, res) => {
    if (req.url === '/api/telemetry') {
      const latest = { device_moved: true, imu_valid: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest, history: [latest] }));
      return;
    }
    if (await handleAgentRoute(req, res, { path: req.url, agent, allowedOrigins })) return;
    res.writeHead(404).end();
  });
  await new Promise(resolve => mockPublic.listen(0, '127.0.0.1', resolve));
  const publicPort = mockPublic.address().port;

  fs.writeFileSync(path.join(dir, 'ca.pem'), 'dummy-ca');
  const srv = await startServer({
    port: 0,
    allow_public_control: true,
    allowed_origins: ['https://smartroom.careerpathdesk.com', 'https://control.careerpathdesk.com'],
    static_dir: staticDir,
    public_api_origin: `http://127.0.0.1:${publicPort}`,
    runtime: path.join(dir, 'runtime'),
    mqtt: { url: 'mqtts://127.0.0.1:1', ca: path.join(dir, 'ca.pem'), username: 'u', password: 'p', devices: ['sim001'] },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Unified/);

    const st = await fetch(`${base}/api/state`);
    assert.equal(st.status, 200);
    const body = await st.json();
    assert.equal(body.public_control, true);

    const tel = await (await fetch(`${base}/api/telemetry`)).json();
    assert.deepEqual(tel.latest, { device_moved: true, imu_valid: false });
    assert.deepEqual(tel.history, [tel.latest]);
    const agentStatus = await (await fetch(`${base}/api/agent/status`)).json();
    assert.equal(agentStatus.enabled, true);
    const ask = (endpoint, origin) => fetch(`${endpoint}/api/agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ question: 'test' }),
    });
    for (const origin of ['https://smartroom.careerpathdesk.com', 'https://control.careerpathdesk.com']) {
      const response = await ask(base, origin);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.deepEqual(result, { question: 'test' });
    }
    const direct = `http://127.0.0.1:${publicPort}`;
    const pages = await ask(direct, 'https://confidence-huang.github.io');
    assert.equal(pages.status, 200);
    assert.equal(pages.headers.get('access-control-allow-origin'), 'https://confidence-huang.github.io');
    const foreignAgent = await ask(direct, 'https://evil.example.invalid');
    assert.equal(foreignAgent.status, 403);
    assert.equal((await foreignAgent.json()).error, 'ORIGIN_NOT_ALLOWED');
    assert.equal((await ask(base, 'https://evil.example.invalid')).status, 401);

    const foreign = await fetch(`${base}/api/state`, { headers: { Origin: 'https://evil.example.invalid' } });
    assert.equal(foreign.status, 401);

    const badCtrl = await fetch(`${base}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: 'sim001', intent: { mode: 'AUTO' } }),
    });
    assert.equal(badCtrl.status, 409);

    // When the upstream public API is down, the proxy must return 502 with an actionable message.
    await new Promise(resolve => mockPublic.close(resolve));
    const downRes = await ask(base, 'https://smartroom.careerpathdesk.com');
    assert.equal(downRes.status, 502);
    const downJson = await downRes.json();
    assert.equal(downJson.error, 'PUBLIC_API_UNAVAILABLE');
    assert.ok(typeof downJson.message === 'string' && downJson.message.length > 0);
  } finally {
    await srv.stop();
    if (mockPublic.listening) await new Promise(resolve => mockPublic.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('history service migrates existing rows and returns movement as JSON booleans', { timeout: 15000 }, async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { once } = require('node:events');
  const { spawn } = require('node:child_process');
  const { createServer } = require('node:net');
  const { Aedes } = dep('aedes');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'eco-motion-history-'));
  const file = path.join(dir, 'history.sqlite');
  const close = [() => fs.rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const cleanup of close.reverse()) await cleanup(); });

  // Seed the preceding SQLite layouts before starting the real MQTT history process.
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE telemetry (
    device_id TEXT, seq INTEGER, room_id TEXT, captured_at TEXT, received_at TEXT,
    simulated INTEGER, people_count INTEGER, temperature_c REAL, humidity_pct REAL, light_lux REAL
  );
  INSERT INTO telemetry VALUES ('ev001', 1, 'room01', '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z', 0, 1, 23, 51, 105);
  CREATE TABLE telemetry_v2 (
    device_id TEXT NOT NULL, seq INTEGER NOT NULL, room_id TEXT NOT NULL,
    captured_at TEXT NOT NULL, received_at TEXT NOT NULL, simulated INTEGER NOT NULL,
    people_count INTEGER, temperature_c REAL NOT NULL, humidity_pct REAL NOT NULL,
    light_lux REAL, light_raw_u16 INTEGER, air_valid INTEGER, air_status INTEGER,
    eco2_ppm INTEGER, tvoc_ppb INTEGER, PRIMARY KEY(device_id, seq)
  );
  INSERT INTO telemetry_v2 VALUES ('ev001', 2, 'room01', '2026-01-01T00:01:00Z',
    '2026-01-01T00:01:00Z', 0, NULL, 23, 51, 105, NULL, 1, 0, 425, 12);`);
  db.close();

  const broker = await Aedes.createBroker();
  const server = createServer(broker.handle); // Loopback only, with fixture topics and database.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  close.push(() => new Promise(resolve => server.close(() => broker.close(resolve))));
  const mqttUrl = `mqtt://127.0.0.1:${server.address().port}`;
  const topic = 'classroom/test/telemetry';
  const history = spawn(process.execPath, [path.resolve(__dirname, '../../../pipeline/history.js')], {
    env: { ...process.env, MQTT_URL: mqttUrl, MQTT_TOPIC: topic, HISTORY_DB: file,
      HISTORY_PORT: '0', HISTORY_API_ONLY: '1', ALLOW_PLAINTEXT_TEST: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  history.stdout.on('data', chunk => { logs += chunk; });
  history.stderr.on('data', chunk => { logs += chunk; });
  close.push(async () => {
    if (history.exitCode === null && history.signalCode === null) {
      const exit = once(history, 'exit');
      history.kill();
      await exit;
    }
  });
  await until(() => logs.includes('SITE_READY') && logs.includes('SUBSCRIBED') || history.exitCode !== null);
  assert.match(logs, /SUBSCRIBED/, logs);
  const [, origin] = /SITE_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(logs);
  const get = async () => (await fetch(origin + '/api/telemetry')).json();
  const seeded = await get();
  assert.deepEqual(seeded.history.map(row => [row.seq, row.device_moved, row.imu_valid]), [[2, false, false], [1, false, false]]);
  assert.equal(seeded.latest.eco2_ppm, 425);
  assert.equal(seeded.latest.tts_muted, null);

  const sender = await mqtt.connectAsync(mqttUrl, { reconnectPeriod: 0 });
  close.push(() => sender.endAsync(true));
  const payload = { schema_version: 1, type: 'telemetry', device_id: 'ev001', room_id: 'room01',
    captured_at: new Date().toISOString(), simulated: false, people_count: null,
    temperature_c: 23, humidity_pct: 51, light_lux: 105 };
  for (const [index, moved] of [true, false, undefined].entries()) {
    const seq = index + 3;
    const imu_valid = moved === false ? true : undefined;
    await sender.publishAsync(topic, JSON.stringify({ ...payload, seq, device_moved: moved, imu_valid, tts_muted: moved }), { qos: 1 });
    await until(() => logs.includes(`"seq":${seq}`));
    const { latest, history: rows } = await get();
    assert.equal(latest.seq, seq);
    assert.equal(latest.device_moved, moved ?? false);
    assert.equal(latest.imu_valid, imu_valid ?? false);
    assert.equal(latest.tts_muted, moved ?? null);
    assert.deepEqual(rows.find(row => row.seq === 3).device_moved, true);
  }
});
