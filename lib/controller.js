'use strict';
// Local control of a NEO Smart Controller. HTTP (port 8838) reports errors but needs the controller
// ID; TCP (port 8839) needs no ID but never says whether a command was accepted.
const net = require('net');

const SPACING_MS = 700;
const TIMEOUT_MS = 10000;
const DOWN_MS = 30000; // after a failure, don't make every queued command wait for a second try
const GATHER_MS = 150; // time for the rest of a room to get the same command
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class NeoController {
  constructor({ host, id, key, log, findHost, httpPort = 8838, tcpPort = 8839, spacing = SPACING_MS, gather = GATHER_MS }) {
    Object.assign(this, { host, id, key, log, findHost, httpPort, tcpPort, spacing, gather });
    this.queue = [];
    this.lastHash = 0;
  }

  /**
   * Queue a command; the controller handles one at a time. Gives false if it was no longer wanted.
   * With `room` ({ command, size }), if all shades of a room are waiting to do the same thing, one
   * room command is sent for them all and each gets 'room'.
   */
  send(command, wanted = () => true, room = null) {
    return new Promise((resolve, reject) => {
      this.queue.push({ command, wanted, room, at: Date.now(), resolve, reject });
      if (!this.busy) this.run();
    });
  }

  async run() {
    this.busy = true;
    while (this.queue.length) {
      const [first] = this.queue;
      if (first.room) await sleep(Math.max(0, first.at + this.gather - Date.now()));
      this.queue = this.queue.filter((j) => j.wanted() || j.resolve(false));
      const job = this.queue[0];
      if (!job) break;
      if (job !== first) continue;
      const same = job.room ? this.queue.filter((j) => j.room && j.room.command === job.room.command) : [];
      const whole = same.length > 1 && new Set(same.map((j) => j.command)).size === job.room.size;
      const jobs = whole ? same : [job];
      this.queue = this.queue.filter((j) => !jobs.includes(j));
      const command = whole ? job.room.command : job.command;
      this.log.debug(`Sending ${command}`);
      try {
        await this.sendOrRetry(command, () => jobs.some((j) => j.wanted()));
        jobs.forEach((j) => j.resolve(whole ? 'room' : true));
      } catch (err) {
        jobs.forEach((j) => j.reject(err));
      }
      await sleep(this.spacing);
    }
    this.busy = false;
  }

  async sendOrRetry(command, wanted) {
    const once = () => (this.id ? this.sendHttp(command) : this.sendTcp(command));
    try {
      await once();
      this.failedAt = 0;
    } catch (err) {
      if (err.refused) throw err;
      const recent = this.failedAt && Date.now() - this.failedAt < DOWN_MS;
      this.failedAt = Date.now();
      if (recent || !wanted()) throw this.unreachable();
      // The router may have given the controller a new address.
      const host = this.findHost && await this.findHost().catch(() => null);
      if (host && host !== this.host) {
        this.log.info(`The controller's address is now ${host}`);
        this.host = host;
      }
      try { await once(); } catch (again) { throw again.refused ? again : this.unreachable(); }
      this.failedAt = 0;
    }
  }

  unreachable() { return new Error(`the controller did not answer at ${this.host}`); }

  nextHash() {
    let hash = Date.now() % 10000000;
    if (hash === this.lastHash) hash = (hash + 1) % 10000000;
    this.lastHash = hash;
    return String(hash).padStart(7, '0');
  }

  async sendHttp(command) {
    const call = async (id) => {
      const query = new URLSearchParams({ command, id, hash: this.nextHash() });
      const res = await fetch(`http://${this.host}:${this.httpPort}/neo/v1/transmit?${query}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.arrayBuffer();
      return res.status;
    };
    let status = await call(this.id);
    // Some firmware expects the full ID that the app uses.
    if (status === 401 && this.key && this.key !== this.id) {
      status = await call(this.key);
      if (status === 200) this.id = this.key;
    }
    if (status === 409) status = await call(this.id);
    if (status === 200) return;
    const why = { 400: 'the command was not valid', 401: 'the controller ID is wrong' }[status] || `HTTP ${status}`;
    throw Object.assign(new Error(`the controller refused it: ${why}`), { refused: true });
  }

  sendTcp(command) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.tcpPort, this.host, () => socket.write(`${command}\r\n`));
      const finish = (err) => { socket.destroy(); if (err) reject(err); else resolve(); };
      socket.setTimeout(TIMEOUT_MS, () => finish(new Error('the controller did not answer')));
      socket.once('data', () => finish());
      socket.once('error', finish);
      socket.once('close', () => finish(new Error('the controller closed the connection')));
    });
  }
}

module.exports = { NeoController };
