'use strict';
// NEO Smart Blinds account: reads the shade list, battery and position. Never sends shade commands.
const crypto = require('crypto');

const API = 'https://api.neosmartblinds.com';
const IOT_HOST = (region) => `a354idqvlk1vo3-ats.iot.${region}.amazonaws.com`;
const REDIRECT_URI = 'https://app.neosmartblinds.com/oauth/callback';
const TIMEOUT_MS = 15000;

class AuthError extends Error {}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function decodeToken(token) {
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const controllers = (claims.ctrv2 || []).map((key) => {
    const [uuid, type, region] = key.split(',');
    return { key, uuid, type: type || 'particle', region: region || 'us-east-1' };
  });
  return { userId: String(claims.usr), locationId: claims.loc, controllers };
}

/** Motor status is 5 bytes of hex: battery, target, limit range, percent closed, flags. */
function parseStatus(hex, timestamp) {
  if (typeof hex !== 'string' || !/^([0-9a-f]{2}){5,}$/i.test(hex)) return null;
  const d = Buffer.from(hex, 'hex');
  const pct = (v) => (v <= 100 ? v : null);
  return {
    battery: pct(d[0]),
    targetClosed: pct(d[1]),
    closed: pct(d[3]),
    running: Boolean(d[4] & 1),
    goingDown: Boolean(d[4] & 2),
    charging: Boolean(d[4] & 32),
    time: (Number(timestamp) || 0) * 1000,
  };
}

/** A motor whose clock has reset reports the year 2000; use the time NEO received the report instead. */
function motorTime(t, meta) {
  if (t > 1577836800) return t; // 2020
  return (meta && meta.s && meta.s.timestamp) || 0;
}

/** Turn the account's rooms into a flat list of shades. */
function parseShades(location, controllers) {
  const shades = [];
  const find = (id) => controllers.find((c) => c.key === id || c.uuid === id);
  for (const [roomId, room] of Object.entries(location.rooms || {})) {
    if (!room || !room.token) continue;
    const controller = find(room.controller) || (controllers.length === 1 ? controllers[0] : undefined);
    const inRoom = [];
    for (const [channel, blind] of Object.entries(room.blinds || {})) {
      if (!blind) continue;
      const more = blind.more || {};
      let info = {};
      try { info = JSON.parse(more.motorInfo || '{}') || {}; } catch { /* not JSON: ignore */ }
      const bleName = more.bleName || null;
      inRoom.push({
        id: `${roomId}:${channel}`,
        name: blind.name || `${room.name || 'Shade'} ${channel}`,
        room: room.name || '',
        code: `${room.token}-${String(channel).padStart(2, '0')}`,
        motor: blind.motorCode || 'no',
        percent: blind.hasPercent !== false,
        bleName,
        firmware: more.firmware || null,
        hasBattery: /^(NEO|NMB)/.test(bleName || '') && info.hasBattery !== false,
        thing: more.thingName || null,
        region: more.region || 'us-east-1',
        controllerId: controller ? controller.uuid : null,
        controllerKey: controller ? controller.key : null,
      });
    }
    // Shades of one kind that report back can share a command: channel 15 is the whole room.
    const [first] = inRoom;
    if (inRoom.length > 1 && inRoom.every((s) => s.hasBattery && s.percent && s.motor === first.motor && !s.code.endsWith('-15'))) {
      inRoom.forEach((s) => { s.group = { code: `${room.token}-15`, size: inRoom.length }; });
    }
    shades.push(...inRoom);
  }
  return shades;
}

function signedMqttUrl(region, host, creds, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/iotdata/aws4_request`;
  const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  const sha = (msg) => crypto.createHash('sha256').update(msg).digest('hex');
  const query = `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${encodeURIComponent(`${creds.AccessKeyId}/${scope}`)}`
    + `&X-Amz-Date=${stamp}&X-Amz-Expires=86400&X-Amz-SignedHeaders=host`;
  const request = ['GET', '/mqtt', query, `host:${host}`, '', 'host', sha('')].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha(request)].join('\n');
  const key = [day, region, 'iotdata', 'aws4_request'].reduce((k, part) => hmac(k, part), `AWS4${creds.SecretAccessKey}`);
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  return `wss://${host}/mqtt?${query}&X-Amz-Signature=${signature}&X-Amz-Security-Token=${encodeURIComponent(creds.SessionToken)}`;
}

class NeoCloud {
  constructor({ email, password, log, fetch: f, mqttConnect }) {
    this.email = email;
    this.password = password;
    this.log = log;
    this.fetch = f || globalThis.fetch;
    this.mqttConnect = mqttConnect || ((...a) => require('mqtt').connect(...a));
    this.clients = new Map();
    this.seen = new Map();
    this.timers = new Set();
    this.stopped = false;
  }

  async request(url, { method = 'GET', json, form, auth = true, headers = {} } = {}) {
    const h = { Accept: 'application/json', ...headers };
    let body;
    if (json) { body = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
    if (form) { body = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
    if (auth) h.Authorization = `Bearer ${this.accessToken}`;
    const res = await this.fetch(url.startsWith('http') ? url : API + url, {
      method, headers: h, body, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty or not JSON */ }
    return { ok: res.ok, status: res.status, data };
  }

  async login() {
    const verifier = b64url(crypto.randomBytes(48));
    const authorize = await this.request('/oauth/authorize/native', {
      method: 'POST',
      auth: false,
      json: {
        username: this.email,
        password: this.password,
        client_id: 'mobile',
        redirect_uri: REDIRECT_URI,
        code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
      },
    });
    const reason = authorize.data && authorize.data.error;
    if (authorize.status === 401 || ['access_denied', 'invalid_grant', 'invalid_credentials'].includes(reason)) {
      throw new AuthError('NEO rejected the email or password');
    }
    if (!authorize.ok || !authorize.data || !authorize.data.code) {
      throw new Error(`NEO sign-in failed (HTTP ${authorize.status})`);
    }
    const token = await this.request('/oauth/token', {
      method: 'POST',
      auth: false,
      form: {
        grant_type: 'authorization_code',
        code: authorize.data.code,
        redirect_uri: authorize.data.redirect_uri || REDIRECT_URI,
        client_id: 'mobile',
        code_verifier: verifier,
      },
    });
    this.useToken(token, 'sign-in');
  }

  useToken({ ok, status, data }, what) {
    if (!ok || !data || !data.access_token) throw new Error(`NEO ${what} failed (HTTP ${status})`);
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token;
    Object.assign(this, decodeToken(data.access_token));
  }

  /** Authorised request; renews the sign-in once if it has expired. */
  async api(url, options) {
    if (!this.accessToken) await this.login();
    let res = await this.request(url, options);
    if (res.status === 401) {
      const refreshed = this.refreshToken && await this.request('/oauth/token', {
        method: 'POST', auth: false, form: { refresh_token: this.refreshToken, grant_type: 'refresh_token', client_id: 'mobile' },
      });
      if (refreshed && refreshed.ok && refreshed.data && refreshed.data.access_token) this.useToken(refreshed, 'token refresh');
      else await this.login();
      res = await this.request(url, options);
    }
    if (!res.ok) throw new Error(`NEO request failed (HTTP ${res.status})`);
    return res.data;
  }

  async getShades() {
    if (!this.accessToken) await this.login();
    const location = await this.api(`/location/${this.locationId}`);
    return parseShades(location || {}, this.controllers);
  }

  async getControllerHost(controllerKey) {
    const data = await this.api(`/controllers/${controllerKey}/network`);
    return data && data.data && data.data.result && data.data.result.local;
  }

  async getAwsCredentials() {
    const openID = await this.api('/permission_init', { method: 'POST', json: {} });
    if (!openID || !openID.token || !openID.role) throw new Error('NEO did not grant access to shade status');
    const { ok, status, data } = await this.request('https://sts.amazonaws.com/', {
      method: 'POST',
      auth: false,
      form: {
        Action: 'AssumeRoleWithWebIdentity',
        Version: '2011-06-15',
        RoleArn: openID.role,
        RoleSessionName: this.userId,
        WebIdentityToken: openID.token,
      },
    });
    const creds = data && data.AssumeRoleWithWebIdentityResponse
      && data.AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials;
    if (!ok || !creds) throw new Error(`Could not get access to shade status (HTTP ${status})`);
    return creds;
  }

  /** Watch live status. onStatus receives (motorName, status). */
  watch(shades, onStatus) {
    const byRegion = new Map();
    const add = (region, thing) => {
      if (!byRegion.has(region)) byRegion.set(region, new Set());
      byRegion.get(region).add(thing);
    };
    for (const c of this.controllers.filter((x) => x.type === 'esp32')) add(c.region, c.uuid);
    for (const s of shades.filter((x) => x.thing)) add(s.region, s.thing);
    for (const [region, things] of byRegion) this.connect(region, [...things], onStatus, 0);
  }

  async connect(region, things, onStatus, attempt) {
    if (this.stopped) return;
    let done = false;
    let openedAt = 0;
    const retry = (why) => {
      if (done || this.stopped) return;
      done = true;
      this.clients.delete(region);
      // A connection that lasted a while starts the wait over; quick failures wait longer each time.
      const next = openedAt && Date.now() - openedAt > 60000 ? 0 : attempt + 1;
      const wait = Math.min(600000, 5000 * 2 ** next);
      (next > 2 ? this.log.warn : this.log.debug)(`Battery and position updates disconnected (${why}); retrying in ${Math.round(wait / 1000)}s`);
      this.later(() => this.connect(region, things, onStatus, next), wait);
    };
    try {
      const creds = await this.getAwsCredentials();
      if (this.stopped) return;
      const host = IOT_HOST(region);
      // The app connects as <user>, then <user>-1; only its last fallback is <user>-2.
      const client = this.mqttConnect(signedMqttUrl(region, host, creds), {
        clientId: `${this.userId}-2`, keepalive: 60, reconnectPeriod: 0, clean: true, connectTimeout: 15000, protocol: 'wss',
      });
      this.clients.set(region, client);
      const base = `/shadow/name/${this.userId}`;
      client.on('connect', () => {
        openedAt = Date.now();
        client.subscribe([`$aws/things/+${base}/update/documents`, `$aws/things/+${base}/get/accepted`], (err) => {
          if (err) { client.end(true); retry('subscription refused'); return; }
          this.log.info('Connected for battery and position updates');
          for (const t of things) client.publish(`$aws/things/${t}${base}/get`, '');
        });
      });
      client.on('message', (topic, payload) => {
        let msg;
        try { msg = JSON.parse(payload.toString()); } catch { return; }
        const doc = msg.current || msg;
        const { state } = doc;
        const received = (doc.metadata && doc.metadata.reported && doc.metadata.reported.motors) || {};
        const motors = state && state.reported && state.reported.motors;
        this.readMotors(motors || {}, received, Boolean(msg.current), onStatus);
      });
      client.on('error', (err) => { client.end(true); retry(err.message); });
      client.on('close', () => retry('connection closed'));
    } catch (err) {
      if (err instanceof AuthError) {
        this.log.error(`${err.message}. Battery and position updates are off until you fix it and restart.`);
        return;
      }
      retry(err.message);
    }
  }

  /**
   * Every message repeats the last reading of all motors, and a motor can be listed twice under an old
   * and a new prefix. Pass on the newest reading of each, and mark the ones that changed just now.
   */
  readMotors(motors, received, live, onStatus) {
    const newest = new Map();
    for (const [name, m] of Object.entries(motors)) {
      const reading = m && `${m.t}|${m.s}`;
      const before = this.seen.get(name);
      const same = before && before.reading === reading;
      const status = m && parseStatus(m.s, motorTime(m.t, received[name]));
      if (!status) continue;
      if (same) status.time = before.time; // sent again, not read again
      status.fresh = Boolean(live && before && !same);
      this.seen.set(name, { reading, time: status.time });
      const id = name.slice(-4).toLowerCase();
      const other = newest.get(id);
      if (!other || (status.fresh && !other.status.fresh)
        || (status.fresh === other.status.fresh && status.time >= other.status.time)) newest.set(id, { name, status });
    }
    for (const { name, status } of newest.values()) onStatus(name, status);
  }

  later(fn, ms) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearTimeout);
    this.clients.forEach((c) => c.end(true));
  }
}

module.exports = { NeoCloud, AuthError, parseStatus, parseShades, decodeToken, signedMqttUrl };
