'use strict';
const net = require('net');
const { NeoCloud, AuthError } = require('./lib/cloud');
const { NeoController } = require('./lib/controller');
const { Shade } = require('./lib/shade');

const PLUGIN_NAME = 'homebridge-neosmartblinds-revived';
const PLATFORM_NAME = 'NEOSmartBlinds';
// The plugin's first name. HomeKit IDs are made from it, so changing it would lose rooms and automations.
const ID_PREFIX = 'homebridge-smartshades';
const REFRESH_MS = 6 * 3600 * 1000; // pick up new, renamed and removed shades

const isLocalIp = (ip) => net.isIPv4(ip || '') && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const suffix = (name) => String(name || '').slice(-4).toLowerCase();

class NEOSmartBlindsPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.shades = new Map();
    this.controllers = new Map();
    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => {
      clearTimeout(this.retryTimer);
      if (this.cloud) this.cloud.stop();
      this.shades.forEach((s) => s.stop());
    });
  }

  configureAccessory(accessory) { this.cached.set(accessory.UUID, accessory); }

  /** Address from the settings; 127.0.0.1 was only a placeholder in version 1. */
  get host() { return this.config.host && this.config.host !== '127.0.0.1' ? this.config.host : null; }

  start() {
    const manual = this.manualShades();
    if (!this.config.email || !this.config.password) {
      if (!manual.length) this.log.warn('Add your NEO account in the plugin settings to find your shades.');
      this.apply(manual);
      return;
    }
    // Work straight away from what was found last time, even without internet.
    for (const acc of this.cached.values()) if (acc.context.shade) this.addShade(acc.context.shade);
    this.cloud = new NeoCloud({ email: this.config.email, password: this.config.password, log: this.log });
    this.discover(0);
  }

  manualShades() {
    const list = Array.isArray(this.config.shades) ? this.config.shades : [];
    return list.filter((s) => s && s.code).map((s) => ({
      id: s.code,
      name: s.name || s.code,
      code: s.code,
      motor: s.motorType || 'bf',
      travelSeconds: s.travelSeconds,
      controllerId: this.config.controllerID || null,
      host: this.host,
    }));
  }

  async discover(attempt) {
    try {
      const found = await this.cloud.getShades();
      // Removing shades also removes their rooms and automations, so don't trust an empty answer.
      if (!found.length && [...this.cached.values()].some((a) => a.context.shade)) throw new Error('it listed no shades');
      const manual = new Map(this.manualShades().map((s) => [s.code, s]));
      const hosts = new Map();
      for (const s of found) {
        if (!hosts.has(s.controllerKey)) hosts.set(s.controllerKey, await this.findHost(s));
        s.host = hosts.get(s.controllerKey);
        const extra = manual.get(s.code);
        if (extra) {
          s.travelSeconds = extra.travelSeconds;
          manual.delete(s.code);
        }
      }
      if (found.length !== this.foundCount) this.log.info(`Found ${found.length} shade${found.length === 1 ? '' : 's'} in your NEO account`);
      this.apply([...found, ...manual.values()]);
      this.foundCount = found.length;
      if (!this.watching) this.cloud.watch(found, (name, status) => this.onStatus(name, status));
      this.watching = true;
      this.retryTimer = setTimeout(() => this.discover(0), REFRESH_MS);
      this.retryTimer.unref();
    } catch (err) {
      if (err instanceof AuthError) {
        this.log.error(`${err.message}. Check them in the plugin settings, then restart Homebridge.`);
        return;
      }
      const wait = Math.min(600, 15 * 2 ** attempt);
      (this.watching ? this.log.debug : this.log.warn)(`Could not read your NEO account (${err.message}); retrying in ${wait}s`);
      this.retryTimer = setTimeout(() => this.discover(attempt + 1), wait * 1000);
    }
  }

  async findHost(shade) {
    if (this.host) return this.host;
    const known = [...this.cached.values()].map((a) => a.context.shade)
      .find((s) => s && s.host && s.controllerKey === shade.controllerKey);
    try {
      const ip = shade.controllerKey && await this.cloud.getControllerHost(shade.controllerKey);
      if (isLocalIp(ip)) return ip;
    } catch (err) {
      this.log.debug(`Controller address lookup failed: ${err.message}`);
    }
    if (known) return known.host;
    this.log.warn("Could not find your controller's address. Enter its IP address in the plugin settings.");
    return null;
  }

  controllerFor({ host, controllerId, controllerKey }) {
    if (!host) return null;
    const id = `${host}|${controllerId}`;
    if (!this.controllers.has(id)) {
      const findHost = async () => {
        if (this.host || !this.cloud || !controllerKey) return null;
        const ip = await this.cloud.getControllerHost(controllerKey);
        return isLocalIp(ip) ? ip : null;
      };
      this.controllers.set(id, new NeoController({ host, id: controllerId, key: controllerKey, log: this.log, findHost }));
    }
    return this.controllers.get(id);
  }

  uuid(shade) { return this.api.hap.uuid.generate(`${ID_PREFIX}:${shade.id}`); }

  /**
   * The same shade has one ID when it is added by hand and another from the account. When it moves from
   * one to the other, keep the accessory that is already there, with its room and automations.
   */
  keepIds(list) {
    const used = new Set(list.map((s) => this.uuid(s)));
    for (const s of list) {
      if (this.cached.has(this.uuid(s))) continue;
      const old = [...this.cached.values()].find((a) => a.context.shade && a.context.shade.code === s.code && !used.has(a.UUID));
      if (!old) continue;
      s.id = old.context.shade.id;
      used.add(old.UUID);
    }
  }

  /** Make HomeKit match this exact list of shades. */
  apply(list) {
    this.keepIds(list);
    const wanted = new Set(list.map((s) => this.uuid(s)));
    list.forEach((s) => this.addShade(s));
    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    for (const acc of stale) {
      const shade = this.shades.get(acc.UUID);
      if (shade) shade.stop();
      this.shades.delete(acc.UUID);
      this.cached.delete(acc.UUID);
      this.log.info(`Removed shade: ${acc.displayName}`);
    }
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
  }

  addShade(info) {
    const uuid = this.uuid(info);
    let accessory = this.cached.get(uuid);
    const isNew = !accessory;
    if (isNew) {
      accessory = new this.api.platformAccessory(info.name, uuid, this.api.hap.Categories.WINDOW_COVERING);
      this.cached.set(uuid, accessory);
    }
    const running = this.shades.get(uuid);
    const unchanged = running && JSON.stringify(accessory.context.shade) === JSON.stringify(info);
    if (unchanged) return;
    if (running) running.stop();
    if (accessory.displayName !== info.name) {
      this.log.info(`Renamed shade: ${accessory.displayName} is now ${info.name}`);
      accessory.displayName = info.name;
      if (accessory._associatedHAPAccessory) accessory._associatedHAPAccessory.displayName = info.name;
    }
    accessory.context.shade = info;
    this.shades.set(uuid, new Shade({
      accessory, hap: this.api.hap, log: this.log, controller: this.controllerFor(info), options: this.config,
    }));
    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info(`Added shade: ${info.name}`);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  /** NEO names the same motor differently in places; the last four characters identify it. */
  onStatus(motorName, status) {
    for (const shade of this.shades.values()) {
      if (shade.info.bleName && suffix(shade.info.bleName) === suffix(motorName)) shade.report(status);
    }
  }
}

module.exports = (api) => { api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, NEOSmartBlindsPlatform); };
module.exports.NEOSmartBlindsPlatform = NEOSmartBlindsPlatform;
