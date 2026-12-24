'use strict';
// Motors that move to a percentage on their own.
const PERCENT_MOTORS = new Set(['no', 'db', 'ra', 'rb', 'ap', 'bl', 'mb', 'jo']);
const SETTLE_MS = 400; // a dragged slider sends many values; use the last one
const ASSUME_MS = 45000; // without a report by now, assume the shade arrived

class Shade {
  constructor({ accessory, hap, log, controller, options = {}, settleMs = SETTLE_MS, assumeMs = ASSUME_MS, now = Date.now }) {
    Object.assign(this, { accessory, hap, controller, options, settleMs, assumeMs, now });
    this.info = accessory.context.shade;
    this.log = {
      info: (m) => log.info(`[${this.info.name}] ${m}`),
      warn: (m) => log.warn(`[${this.info.name}] ${m}`),
      debug: (m) => log.debug(`[${this.info.name}] ${m}`),
    };
    const saved = accessory.context.position;
    this.current = Number.isInteger(saved) ? saved : 50;
    this.target = this.current;
    this.commandAt = 0;
    this.setup();
  }

  /** Seconds for a full trip: only for motors that can't go to a percentage. */
  get timed() { return !this.canPercent && this.info.travelSeconds > 0; }

  get canPercent() { return PERCENT_MOTORS.has(this.info.motor) && this.info.percent !== false; }

  setup() {
    const { Service: S, Characteristic: C } = this.hap;
    const acc = this.accessory;
    acc.getService(S.AccessoryInformation)
      .setCharacteristic(C.Name, this.info.name)
      .setCharacteristic(C.Manufacturer, 'NEO Smart Blinds')
      .setCharacteristic(C.Model, `Smart Shade (${this.info.motor})`)
      .setCharacteristic(C.SerialNumber, this.info.code);
    const w = this.service = acc.getService(S.WindowCovering) || acc.addService(S.WindowCovering, this.info.name);
    w.setPrimaryService(true);
    w.setCharacteristic(C.Name, this.info.name);
    w.getCharacteristic(C.CurrentPosition).onGet(() => this.current);
    w.getCharacteristic(C.PositionState).onGet(() => this.positionState());
    w.getCharacteristic(C.TargetPosition).onGet(() => this.target).onSet((v) => this.setTarget(v));
    this.publish();
    this.button('favorite', 'Favorite', this.options.favoriteButtons, 'gp');
    this.button('stop', 'Stop', this.options.stopButtons, 'sp');
    this.battery = this.info.hasBattery ? acc.getService(S.Battery) : null;
    if (!this.info.hasBattery && acc.getService(S.Battery)) acc.removeService(acc.getService(S.Battery));
  }

  button(subtype, label, enabled, action) {
    const { Service: S, Characteristic: C } = this.hap;
    const existing = this.accessory.getServiceById(S.Switch, subtype);
    if (!enabled) { if (existing) this.accessory.removeService(existing); return; }
    const sw = existing || this.accessory.addService(S.Switch, `${this.info.name} ${label}`, subtype);
    if (!sw.testCharacteristic(C.ConfiguredName)) sw.addOptionalCharacteristic(C.ConfiguredName);
    sw.setCharacteristic(C.ConfiguredName, label);
    sw.getCharacteristic(C.On).onGet(() => false).onSet(async (on) => {
      if (!on) return;
      setTimeout(() => sw.updateCharacteristic(C.On, false), 500);
      this.cancelMove();
      await this.transmit(action);
      if (action === 'sp') { this.target = this.current; this.publish(); }
    });
  }

  positionState() {
    const P = this.hap.Characteristic.PositionState;
    if (this.target === this.current) return P.STOPPED;
    return this.target > this.current ? P.INCREASING : P.DECREASING;
  }

  publish() {
    const C = this.hap.Characteristic;
    this.accessory.context.position = this.current;
    this.service.updateCharacteristic(C.TargetPosition, this.target);
    this.service.updateCharacteristic(C.CurrentPosition, this.current);
    this.service.updateCharacteristic(C.PositionState, this.positionState());
  }

  cancelMove() {
    clearTimeout(this.settleTimer);
    clearTimeout(this.assumeTimer);
    clearInterval(this.moveTimer);
  }

  setTarget(value) {
    this.cancelMove();
    this.target = value;
    this.commandAt = this.now();
    this.settleTimer = setTimeout(() => { this.move(value).catch(() => {}); }, this.settleMs);
  }

  async move(value) {
    let goal = value;
    if (!this.canPercent && !this.timed && value !== 0 && value !== 100) {
      goal = value >= 50 ? 100 : 0; // this motor can only open or close
      this.target = goal;
    }
    let action = this.canPercent ? String(100 - goal).padStart(2, '0') : null;
    if (goal === 100) action = 'up';
    if (goal === 0) action = 'dn';
    if (!action) {
      if (goal === this.current) {
        await this.transmit('sp'); // it may still be moving from an interrupted trip
        this.publish();
        return;
      }
      action = goal > this.current ? 'up' : 'dn';
    }
    this.commandAt = this.now();
    try {
      await this.transmit(action);
    } catch (err) {
      if (this.target === goal) { this.target = this.current; this.publish(); }
      throw err;
    }
    if (this.target !== goal) return; // a newer request took over while this one was sent
    this.publish();
    if (this.timed) this.trackTimed(goal);
    else this.assumeTimer = setTimeout(() => { this.current = this.target; this.publish(); }, this.assumeMs);
  }

  trackTimed(goal) {
    const from = this.current;
    const start = this.now();
    const total = Math.abs(goal - from) / 100 * this.info.travelSeconds * 1000;
    this.moveTimer = setInterval(() => {
      const part = total ? Math.min(1, (this.now() - start) / total) : 1;
      this.current = Math.round(from + (goal - from) * part);
      if (part === 1) {
        clearInterval(this.moveTimer);
        if (goal !== 0 && goal !== 100) this.transmit('sp').catch(() => {});
      }
      this.publish();
    }, 100);
  }

  async transmit(action) {
    try {
      if (!this.controller) throw new Error('no controller address is known yet');
      await this.controller.send(`${this.info.code}-${action}${this.info.motor ? `!${this.info.motor}` : ''}`);
    } catch (err) {
      this.log.warn(`Command failed: ${err.message}`);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /** A status report from the motor. */
  report(status) {
    if (status.time && status.time < (this.reportTime || 0)) return;
    this.reportTime = status.time;
    this.reportBattery(status);
    if (status.closed === null || this.timed) return;
    // Reports carry whole seconds. One from before our last command describes the old position.
    if (this.commandAt && status.time + 999 < this.commandAt) return;
    this.current = 100 - status.closed;
    if (status.running) {
      if (status.targetClosed !== null) this.target = 100 - status.targetClosed;
    } else if (this.now() - this.commandAt > 5000) {
      this.target = this.current; // stopped, or moved with the remote
    } else if (this.current !== this.target) {
      return this.publish(); // our command was only just sent: the shade hasn't started yet
    }
    if (!status.running) clearTimeout(this.assumeTimer);
    return this.publish();
  }

  reportBattery({ battery, charging }) {
    if (!this.info.hasBattery || battery === null) return;
    const { Service: S, Characteristic: C } = this.hap;
    if (!this.battery) this.battery = this.accessory.addService(S.Battery, `${this.info.name} Battery`);
    const low = battery <= (this.options.lowBatteryPercent ?? 15);
    this.battery.updateCharacteristic(C.BatteryLevel, battery);
    this.battery.updateCharacteristic(C.StatusLowBattery, low ? 1 : 0);
    this.battery.updateCharacteristic(C.ChargingState, charging ? 1 : 0);
    // At startup an old reading can arrive just before the newest one, so log only the last.
    clearTimeout(this.batteryLogTimer);
    this.batteryLogTimer = setTimeout(() => {
      if (battery !== this.lastBattery) this.log.info(`Battery ${battery}%${charging ? ' (charging)' : ''}`);
      this.lastBattery = battery;
    }, 3000);
    this.batteryLogTimer.unref();
  }

  stop() { this.cancelMove(); clearTimeout(this.batteryLogTimer); }
}

module.exports = { Shade, PERCENT_MOTORS };
