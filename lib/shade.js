'use strict';
// Motors that move to a percentage on their own.
const PERCENT_MOTORS = new Set(['no', 'db', 'ra', 'rb', 'ap', 'bl', 'mb', 'jo']);
const SETTLE_MS = 400; // a dragged slider sends many values; use the last one
// Pausing mid-drag sends a value nobody wanted, and the motor finishes that trip before the next
// one. So wait longer on a part-way value; fully open and fully closed still go out quickly.
const PARTIAL_SETTLE_MS = 1500;
// A motor finishes the trip it is on before it takes up a new command.
const PENDING_MS = 40000;
// When several shades move, the controller passes on one report about every 5 seconds, so a shade can
// be quiet for a minute and still have moved. After this long, send it its own command to be safe.
const ROOM_CHECK_MS = 75000;
const ASSUME_MS = 45000; // without a report by now, assume the shade arrived

class Shade {
  constructor({ accessory, hap, log, controller, options = {}, settleMs = SETTLE_MS, partialSettleMs = PARTIAL_SETTLE_MS, assumeMs = ASSUME_MS, roomCheckMs = ROOM_CHECK_MS, now = Date.now }) {
    Object.assign(this, { accessory, hap, controller, options, settleMs, partialSettleMs, assumeMs, roomCheckMs, now });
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
    this.moveId = 0;
    this.pending = false; // sent, but the motor hasn't reported our target yet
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
      .setCharacteristic(C.Model, this.info.bleName ? `${this.info.motor} - ${this.info.bleName}` : `Smart Shade (${this.info.motor})`)
      .setCharacteristic(C.SerialNumber, this.info.code);
    // HomeKit accepts only numbers here: v1.3.1.b becomes 1.3.1.
    const version = /\d+(\.\d+){1,2}/.exec(this.info.firmware || '');
    if (version) acc.getService(S.AccessoryInformation).setCharacteristic(C.FirmwareRevision, version[0]);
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
    if (this.battery) this.battery.setCharacteristic(C.Name, `${this.info.name} Battery`);
    if (!this.info.hasBattery && acc.getService(S.Battery)) acc.removeService(acc.getService(S.Battery));
  }

  button(subtype, label, enabled, action) {
    const { Service: S, Characteristic: C } = this.hap;
    const existing = this.accessory.getServiceById(S.Switch, subtype);
    if (!enabled) { if (existing) this.accessory.removeService(existing); return; }
    const sw = existing || this.accessory.addService(S.Switch, `${this.info.name} ${label}`, subtype);
    sw.setCharacteristic(C.Name, `${this.info.name} ${label}`);
    if (!existing) { // later on, keep the name the user gave it in the Home app
      sw.addOptionalCharacteristic(C.ConfiguredName);
      sw.setCharacteristic(C.ConfiguredName, label);
    }
    sw.getCharacteristic(C.On).onGet(() => false).onSet(async (on) => {
      if (!on) return;
      setTimeout(() => sw.updateCharacteristic(C.On, false), 500);
      this.cancelMove();
      const id = this.moveId;
      await this.transmit(action, () => id === this.moveId);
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
    clearTimeout(this.roomTimer);
    clearInterval(this.moveTimer);
    this.moveId += 1;
    this.pending = false;
  }

  setTarget(value) {
    clearTimeout(this.settleTimer);
    clearTimeout(this.assumeTimer);
    clearTimeout(this.roomTimer);
    this.moveId += 1;
    this.target = value;
    this.sentAt(true);
    const wait = value === 0 || value === 100 ? this.settleMs : this.partialSettleMs;
    this.settleTimer = setTimeout(() => { this.move(value).catch(() => {}); }, wait);
  }

  sentAt(pending) {
    this.commandAt = this.now();
    this.waitFrom = this.commandAt;
    this.pending = pending;
    this.heard = false;
    this.confirmed = false; // the motor has reported our target
  }

  async move(value) {
    clearInterval(this.moveTimer);
    const id = this.moveId;
    const wanted = () => id === this.moveId;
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
        await this.transmit('sp', wanted); // it may still be moving from an interrupted trip
        this.publish();
        return;
      }
      action = goal > this.current ? 'up' : 'dn';
    }
    let sent;
    try {
      sent = await this.transmit(action, wanted, this.canPercent ? this.info.group : null);
    } catch (err) {
      if (wanted()) { this.pending = false; this.target = this.current; this.publish(); }
      throw err;
    }
    if (!wanted()) return; // a newer request took over while this one was sent
    this.sentAt(this.pending);
    this.publish();
    if (this.timed) this.trackTimed(goal);
    else this.waitForArrival();
    if (sent === 'room' && this.current !== goal) {
      this.roomTimer = setTimeout(() => {
        if (this.confirmed) return;
        this.log.info('No word from this shade since the room command; sending its own');
        this.transmit(action, wanted).catch(() => {});
      }, this.roomCheckMs);
    }
  }

  /** Reports can go missing, so don't show "Opening" forever. */
  waitForArrival() {
    clearTimeout(this.assumeTimer);
    this.assumeTimer = setTimeout(() => {
      if (this.pending && this.heard) {
        this.log.warn(`The shade didn't go to ${this.target}%; it is at ${this.current}%`);
        this.target = this.current;
      } else {
        this.current = this.target;
      }
      this.pending = false;
      this.publish();
    }, this.assumeMs);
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

  /** Skipped if `wanted` says a newer request replaced it while it waited its turn. */
  async transmit(action, wanted, group) {
    const words = { up: 'open', dn: 'close', sp: 'stop', gp: 'go to favorite' };
    const what = words[action] || `go to ${100 - Number(action)}% open`;
    try {
      if (!this.controller) throw new Error('no controller address is known yet');
      const end = `-${action}${this.info.motor ? `!${this.info.motor}` : ''}`;
      const room = group ? { command: group.code + end, size: group.size } : null;
      const sent = await this.controller.send(this.info.code + end, wanted, room);
      if (sent !== false) this.log.info(`Sent${sent === 'room' ? ' to the whole room' : ''}: ${what} (was ${this.current}%)`);
      return sent;
    } catch (err) {
      this.log.warn(`Command failed (${what}): ${err.message}`);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /** A status report from the motor. */
  report(status) {
    // `fresh` readings changed just now, so they count even if the motor's clock is off.
    if (!status.fresh && status.time && status.time < (this.reportTime || 0)) return;
    this.reportTime = status.time;
    this.reportBattery(status);
    if (status.closed === null || this.timed) return;
    // Reports carry whole seconds. One from before our last command describes the old position.
    if (!status.fresh && this.commandAt && status.time + 999 < this.commandAt) return;
    this.logMove(status);
    this.current = 100 - status.closed;
    this.heard = true;
    const goal = status.targetClosed === null ? null : 100 - status.targetClosed;
    const ours = goal === null ? status.running : Math.abs(goal - this.target) <= 1;
    if (ours) this.confirmed = true;
    if (this.pending) {
      if (ours) {
        this.pending = false;
      } else if (this.now() - this.waitFrom < PENDING_MS) {
        // Still on its previous trip: keep showing where it is going next.
        if (status.running) { this.waitFrom = this.now(); if (this.assumeTimer) this.waitForArrival(); }
        this.publish();
        return;
      }
    }
    if (status.running) {
      if (status.targetClosed !== null) this.target = 100 - status.targetClosed;
      this.waitForArrival();
    } else if (this.now() - this.commandAt > 5000) {
      this.pending = false;
      this.target = this.current; // stopped, or moved with the remote
    } else if (this.current !== this.target) {
      return this.publish(); // our command was only just sent: the shade hasn't started yet
    }
    if (!status.running) clearTimeout(this.assumeTimer);
    return this.publish();
  }

  /** Log each change of position, target or movement that the motor reports. */
  logMove({ closed, targetClosed, running }) {
    if (closed === null) return;
    const goal = targetClosed === null ? '' : `, target ${100 - targetClosed}%`;
    const text = `Shade reports ${100 - closed}% open${goal}, ${running ? 'moving' : 'stopped'}`;
    if (text !== this.lastMove) this.log.info(text);
    this.lastMove = text;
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
      // Readings wobble by a percent or two; log only a real change.
      const last = this.lastBattery;
      if (last && last.charging === charging && Math.abs(battery - last.battery) < 5) return;
      this.log.info(`Battery ${battery}%${charging ? ' (charging)' : ''}`);
      this.lastBattery = { battery, charging };
    }, 3000);
    this.batteryLogTimer.unref();
  }

  stop() { this.cancelMove(); clearTimeout(this.batteryLogTimer); }
}

module.exports = { Shade, PERCENT_MOTORS };
