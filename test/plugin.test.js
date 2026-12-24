'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { NeoCloud, AuthError, parseStatus, parseShades, signedMqttUrl } = require('../lib/cloud');
const { NeoController } = require('../lib/controller');
const { Shade } = require('../lib/shade');
const { NEOShadePlatform } = require('..');
const hap = require(process.env.HAP || '@homebridge/hap-nodejs');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const log = { info() {}, warn() {}, debug() {}, error() {} };
const { Service: S, Characteristic: C } = hap;
const C1 = { uuid: 'CTRL1', key: 'CTRL1,esp32,us-east-1', type: 'esp32', region: 'us-east-1' };

function makeShade(info = {}, options = {}, extra = {}) {
  const accessory = new hap.Accessory('S', hap.uuid.generate(`t${Math.random()}`));
  accessory.context = { shade: { id: 'r:1', name: 'S', code: '021.230-04', motor: 'no', hasBattery: true, bleName: 'NEO-AB12', ...info }, position: extra.position };
  const sent = [];
  const controller = { send: async (c) => { if (extra.fail) throw new Error('nope'); sent.push(c); } };
  const shade = new Shade({ accessory, hap, log, controller, options, settleMs: 5, assumeMs: 60 });
  return { shade, accessory, sent, w: accessory.getService(S.WindowCovering) };
}
const status = (o) => ({ battery: 80, targetClosed: 0, closed: 0, running: false, goingDown: false, charging: false, time: Date.now(), ...o });

test('status bytes are decoded', () => {
  assert.deepStrictEqual(parseStatus('55190a1923', 100), {
    battery: 85, targetClosed: 25, closed: 25, running: true, goingDown: true, charging: true, time: 100000,
  });
  assert.strictEqual(parseStatus('ffffffff00', 1).closed, null);
  assert.strictEqual(parseStatus('zz', 1), null);
});

test('shades are read from the account', () => {
  const [s, wired] = parseShades({ rooms: { r1: { name: 'Bed', token: '021.230', controller: C1.key, blinds: {
    '01': { name: 'Left', motorCode: 'no', more: { bleName: 'NEO-AB12' } },
    '02': { name: 'Right', motorCode: 'bf', more: { bleName: 'NEO-CD34', motorInfo: '{"hasBattery":false}' } },
    '03': null,
  } }, r2: { name: 'No code', blinds: { '01': { name: 'x' } } } } }, [C1]);
  assert.strictEqual(s.code, '021.230-01');
  assert.strictEqual(s.controllerId, 'CTRL1');
  assert.strictEqual(s.hasBattery, true);
  assert.strictEqual(wired.hasBattery, false);
});

test('the slider is inverted, and only the last value is sent', async () => {
  const { shade, sent } = makeShade();
  shade.setTarget(10); shade.setTarget(40); shade.setTarget(70);
  await sleep(20);
  assert.deepStrictEqual(sent, ['021.230-04-30!no']);
  shade.setTarget(100); await sleep(20);
  shade.setTarget(0); await sleep(20);
  shade.setTarget(95); await sleep(20);
  assert.deepStrictEqual(sent.slice(1), ['021.230-04-up!no', '021.230-04-dn!no', '021.230-04-05!no']);
  shade.stop();
});

test('without a report the shade is assumed to arrive', async () => {
  const { shade, w } = makeShade({}, {}, { position: 0 });
  shade.setTarget(60); await sleep(20);
  assert.strictEqual(w.getCharacteristic(C.CurrentPosition).value, 0);
  assert.strictEqual(w.getCharacteristic(C.PositionState).value, C.PositionState.INCREASING);
  await sleep(80);
  assert.strictEqual(w.getCharacteristic(C.CurrentPosition).value, 60);
});

test('a motor without percentage snaps to open or closed', async () => {
  const { shade, sent, w } = makeShade({ motor: 'bf' });
  shade.setTarget(70); await sleep(20);
  assert.deepStrictEqual(sent, ['021.230-04-up!bf']);
  assert.strictEqual(w.getCharacteristic(C.TargetPosition).value, 100);
  shade.stop();
});

test('a timed shade is stopped part of the way', async () => {
  const { shade, sent } = makeShade({ motor: 'bf', travelSeconds: 1 }, {}, { position: 0 });
  shade.setTarget(50); await sleep(800);
  assert.deepStrictEqual(sent, ['021.230-04-up!bf', '021.230-04-sp!bf']);
  assert.strictEqual(shade.current, 50);
});

test('a report from the remote moves both position and target', () => {
  const { shade, w } = makeShade();
  shade.report(status({ closed: 80 }));
  assert.strictEqual(w.getCharacteristic(C.CurrentPosition).value, 20);
  assert.strictEqual(w.getCharacteristic(C.TargetPosition).value, 20);
});

test('a report from before a command does not undo it, but still updates the battery', async () => {
  const { shade, accessory, w } = makeShade({}, {}, { position: 0 });
  shade.setTarget(60); await sleep(20);
  shade.report(status({ closed: 100, battery: 44, time: Date.now() - 10000 }));
  assert.strictEqual(w.getCharacteristic(C.TargetPosition).value, 60);
  assert.strictEqual(accessory.getService(S.Battery).getCharacteristic(C.BatteryLevel).value, 44);
  shade.stop();
});

test('an older report never replaces a newer one', () => {
  const { shade } = makeShade();
  shade.report(status({ closed: 10, time: 200000 }));
  shade.report(status({ closed: 90, time: 100000 }));
  assert.strictEqual(shade.current, 90);
});

test('battery level, low alert and charging', () => {
  const { shade, accessory } = makeShade();
  assert.strictEqual(accessory.getService(S.Battery), undefined);
  shade.report(status({ battery: 15, charging: true }));
  const b = accessory.getService(S.Battery);
  assert.strictEqual(b.getCharacteristic(C.StatusLowBattery).value, 1);
  assert.strictEqual(b.getCharacteristic(C.ChargingState).value, 1);
  shade.report(status({ battery: 16, time: Date.now() + 1 }));
  assert.strictEqual(b.getCharacteristic(C.StatusLowBattery).value, 0);
});

test('a failed command puts the slider back', async () => {
  const { shade, w } = makeShade({}, {}, { position: 0, fail: true });
  shade.setTarget(60); await sleep(20);
  assert.strictEqual(w.getCharacteristic(C.TargetPosition).value, 0);
});

test('favorite and stop buttons follow the settings', () => {
  const on = makeShade({}, { favoriteButtons: true, stopButtons: true }).accessory;
  assert.ok(on.getServiceById(S.Switch, 'favorite') && on.getServiceById(S.Switch, 'stop'));
  assert.strictEqual(makeShade().accessory.getServiceById(S.Switch, 'stop'), undefined);
});

test('HTTP commands are spaced, unique, and fall back to the full ID', async () => {
  const got = [];
  const server = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    got.push({ at: Date.now(), id: q.get('id'), hash: q.get('hash'), command: q.get('command') });
    res.statusCode = q.get('id') === C1.key ? 200 : 401; res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const c = new NeoController({ host: '127.0.0.1', id: C1.uuid, key: C1.key, log, httpPort: server.address().port, spacing: 50 });
  await Promise.all([c.send('a-up!no'), c.send('a-50!no')]);
  assert.deepStrictEqual(got.map((g) => g.id), [C1.uuid, C1.key, C1.key]);
  assert.strictEqual(got[2].command, 'a-50!no');
  assert.ok(got[2].at - got[1].at >= 45);
  assert.strictEqual(new Set(got.map((g) => g.hash)).size, 3);
  server.closeAllConnections(); server.close();
});

test('TCP is used when there is no controller ID', async () => {
  let got = '';
  const server = net.createServer((s) => s.on('data', (d) => { got += d; s.end(d); })).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  await new NeoController({ host: '127.0.0.1', log, tcpPort: server.address().port, spacing: 1 }).send('x-up');
  assert.strictEqual(got, 'x-up\r\n');
  server.close();
});

const jwt = `x.${Buffer.from(JSON.stringify({ usr: 7, loc: 9, ctrv2: [C1.key] })).toString('base64url')}.y`;
function fakeFetch(calls, { reject } = {}) {
  return async (url, opt) => {
    calls.push({ url, opt });
    const reply = (statusCode, data) => ({ ok: statusCode < 300, status: statusCode, json: async () => data });
    if (url.endsWith('/authorize/native')) return reject ? reply(401, { error: 'invalid_credentials' }) : reply(200, { code: 'c' });
    if (url.endsWith('/oauth/token')) return reply(200, { access_token: jwt, refresh_token: 'r' });
    if (url.endsWith('/location/9')) return reply(200, { rooms: {} });
    if (url.endsWith('/permission_init')) return reply(200, { token: 't', role: 'arn' });
    if (url.includes('sts.')) return reply(200, { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: { AccessKeyId: 'A', SecretAccessKey: 'B', SessionToken: 'C' } } } });
    return reply(404, null);
  };
}

test('sign-in, then live status', async () => {
  const calls = []; const client = new EventEmitter(); const pubs = []; let opts;
  client.subscribe = (t, cb) => { client.topics = t; cb(null); };
  client.publish = (t) => pubs.push(t); client.end = () => {};
  const cloud = new NeoCloud({ email: 'e', password: 'p', log, fetch: fakeFetch(calls), mqttConnect: (u, o) => { opts = o; return client; } });
  assert.deepStrictEqual(await cloud.getShades(), []);
  const seen = [];
  cloud.watch([], (n, s) => seen.push([n, s.battery]));
  await sleep(20);
  client.emit('connect');
  client.emit('message', 't', Buffer.from(JSON.stringify({ current: { state: { reported: { motors: { 'NEO-AB12': { s: '5000000004', t: 5 } } } } } })));
  client.emit('message', 't', Buffer.from('not json'));
  assert.strictEqual(opts.clientId, '7-2');
  assert.deepStrictEqual(pubs, ['$aws/things/CTRL1/shadow/name/7/get']);
  assert.deepStrictEqual(seen, [['NEO-AB12', 80]]);
  assert.strictEqual(calls.filter((c) => c.url.includes('sts.'))[0].opt.headers.Authorization, undefined);
  cloud.stop();
});

test('a wrong password is reported and not retried', async () => {
  const calls = [];
  const cloud = new NeoCloud({ email: 'e', password: 'p', log, fetch: fakeFetch(calls, { reject: true }) });
  await assert.rejects(cloud.getShades(), AuthError);
  assert.strictEqual(calls.length, 1);
});

test('the signed address holds every part AWS needs', () => {
  const u = new URL(signedMqttUrl('us-east-1', 'h.example', { AccessKeyId: 'A', SecretAccessKey: 'B', SessionToken: 'C/+' }, new Date('2026-01-02T03:04:05.678Z')));
  assert.strictEqual(u.searchParams.get('X-Amz-Date'), '20260102T030405Z');
  assert.strictEqual(u.searchParams.get('X-Amz-Security-Token'), 'C/+');
  assert.match(u.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
});

function fakeApi() {
  const api = new EventEmitter();
  Object.assign(api, {
    hap, added: [], removed: [],
    platformAccessory: class { constructor(n, u) { const a = new hap.Accessory(n, u); a.context = {}; return a; } },
    registerPlatformAccessories: (p, n, a) => api.added.push(...a),
    unregisterPlatformAccessories: (p, n, a) => api.removed.push(...a),
    updatePlatformAccessories() {},
  });
  return api;
}

test('version 1 settings still work, and removed shades disappear', () => {
  const api = fakeApi();
  const shades = [{ name: 'A', code: '021.230-01', motorType: 'bf' }, { name: 'B', code: '021.230-02', motorType: 'no' }];
  new NEOShadePlatform(log, { host: '10.0.0.5', controllerID: 'X', shades }, api); // eslint-disable-line no-new
  api.emit('didFinishLaunching');
  assert.deepStrictEqual(api.added.map((a) => a.displayName), ['A', 'B']);
  const api2 = fakeApi();
  const p = new NEOShadePlatform(log, { host: '10.0.0.5', controllerID: 'X', shades: shades.slice(1) }, api2);
  api.added.forEach((a) => p.configureAccessory(a));
  api2.emit('didFinishLaunching');
  assert.deepStrictEqual([api2.added.length, api2.removed.map((a) => a.displayName)], [0, ['A']]);
});

test('a shade renamed in the NEO app is renamed, not added again', () => {
  const api = fakeApi();
  const p = new NEOShadePlatform(log, {}, api);
  const info = { id: 'r:1', name: 'Old', code: '021.230-01', motor: 'no', host: '10.0.0.5' };
  p.addShade(info);
  p.addShade({ ...info, name: 'New' });
  assert.strictEqual(api.added.length, 1);
  assert.strictEqual(api.added[0].displayName, 'New');
  assert.strictEqual(api.added[0].getService(S.WindowCovering).getCharacteristic(C.Name).value, 'New');
});

test('a motor with a reset clock uses the time NEO received its report', async () => {
  const client = new EventEmitter();
  client.subscribe = (t, cb) => cb(null); client.publish = () => {}; client.end = () => {};
  const cloud = new NeoCloud({ email: 'e', password: 'p', log, fetch: fakeFetch([]), mqttConnect: () => client });
  await cloud.getShades();
  const times = [];
  cloud.watch([], (n, st) => times.push(st.time));
  await sleep(20);
  const motors = { 'NMB-AB12': { s: '5000006400', t: 946684816 } };
  client.emit('message', 't', Buffer.from(JSON.stringify({ state: { reported: { motors } }, metadata: { reported: { motors: { 'NMB-AB12': { s: { timestamp: 1800000000 } } } } } })));
  assert.deepStrictEqual(times, [1800000000000]);
  cloud.stop();
});
