'use strict';
// Local control of a NEO Smart Controller. HTTP (port 8838) reports errors but needs the controller
// ID; TCP (port 8839) needs no ID but never says whether a command was accepted.
const net = require('net');

const SPACING_MS = 700;
const TIMEOUT_MS = 10000;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class NeoController {
  constructor({ host, id, key, log, httpPort = 8838, tcpPort = 8839, spacing = SPACING_MS }) {
    Object.assign(this, { host, id, key, log, httpPort, tcpPort, spacing });
    this.tail = Promise.resolve();
    this.lastHash = 0;
  }

  /** Queue a command; the controller handles one at a time. */
  send(command) {
    const run = this.tail.then(async () => {
      this.log.debug(`Sending ${command}`);
      try {
        await (this.id ? this.sendHttp(command) : this.sendTcp(command));
      } finally {
        await sleep(this.spacing);
      }
    });
    this.tail = run.catch(() => {});
    return run;
  }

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
    throw new Error(`the controller refused it: ${why}`);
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
