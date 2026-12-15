const KEY = 'slicc:debugger:675';
const ALARM = 'slicc:debugger:675';
const PLAIN = 'slicc:attached:629';
const ENDED = /not attached|No tab with id/i;
const managers = new WeakMap();

function bounded(promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('debugger rescue timed out')), 2000);
    }),
  ]).finally(() => clearTimeout(timer));
}

class Rescue {
  constructor(api) {
    this.api = api;
    this.records = {};
    this.live = new Map();
    this.chain = Promise.resolve();
    this.incarnation = crypto.randomUUID();
    this.attached = {};
    this.claims = new Map();
    this.loaded = false;
    this.plain = Promise.resolve();
    this.ready = this.start();
    api.alarms?.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM)
        void this.ready
          .catch(() => undefined)
          .then(() => this.recover())
          .catch(() => undefined);
    });
  }

  async start() {
    const stored = await bounded(this.api.storage.session.get([KEY, PLAIN]));
    this.records = stored[KEY] ?? {};
    this.attached = { ...stored[PLAIN] };
    this.loaded = true;
    await this.reclaim();
    await this.recover();
  }

  async reclaim() {
    let changed = false;
    for (const [key, record] of Object.entries(this.attached)) {
      if (record?.incarnation === this.incarnation || this.claims.has(key)) continue;
      const ended = await bounded(this.api.debugger.detach({ tabId: Number(key) })).then(
        () => true,
        (error) => ENDED.test(String(error?.message))
      );
      if (!ended || this.attached[key] !== record) continue;
      delete this.attached[key];
      changed = true;
    }
    if (changed) await this.savePlain().catch(() => undefined);
  }

  savePlain() {
    const attached = structuredClone(this.attached);
    const storage = this.api.storage.session;
    this.plain = this.plain
      .catch(() => undefined)
      .then(() =>
        bounded(
          Object.keys(attached).length > 0
            ? storage.set({ [PLAIN]: attached })
            : storage.remove(PLAIN)
        )
      );
    return this.plain;
  }

  async claim(tabId, owner) {
    await this.ready.catch(() => undefined);
    const key = String(tabId);
    const claims = this.claims.get(key) ?? new Set();
    claims.add(owner);
    this.claims.set(key, claims);
    if (!this.loaded || key in this.attached) return;
    this.attached[key] = { incarnation: this.incarnation };
    await this.savePlain().catch(() => undefined);
  }

  async unclaim(tabId, owner) {
    const key = String(tabId);
    const claims = this.claims.get(key);
    if (!claims?.delete(owner) || claims.size > 0) return;
    this.claims.delete(key);
    if (this.attached[key]?.incarnation !== this.incarnation) return;
    delete this.attached[key];
    await this.savePlain().catch(() => undefined);
  }

  save() {
    const records = structuredClone(this.records);
    this.chain = this.chain.then(() => bounded(this.api.storage.session.set({ [KEY]: records })));
    return this.chain;
  }

  async recover() {
    for (const [key, record] of Object.entries(this.records)) {
      if (this.live.has(key)) continue;
      await this.release(Number(key));
      if (this.records[key] === record) delete this.records[key];
    }
    await this.save();
    if (Object.keys(this.records).length === 0) await this.api.alarms.clear(ALARM);
  }

  async release(tabId) {
    for (const method of ['Debugger.resume', 'Debugger.disable']) {
      await bounded(this.api.debugger.sendCommand({ tabId }, method, {})).catch(() => undefined);
    }
    await bounded(this.api.debugger.detach({ tabId })).catch((error) => {
      if (!/not attached|No tab with id/i.test(String(error?.message))) throw error;
    });
  }

  async own(tabId, token, document = {}) {
    await this.ready;
    const key = String(tabId);
    if (this.live.has(key) && this.live.get(key) !== token)
      throw new Error('debugger already owned');
    this.records[key] = { ...document, token, deadline: 0 };
    this.live.set(key, token);
    await this.save();
    await this.api.alarms.create(ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
  }

  async pause(tabId, token, deadline, document = {}) {
    const key = String(tabId);
    if (this.live.get(key) !== token) throw new Error('debugger owner lost');
    this.records[key] = { ...this.records[key], ...document, token, deadline };
    await this.save();
  }

  abandon(tabId, token) {
    const key = String(tabId);
    if (this.live.get(key) === token) this.live.delete(key);
  }

  async forget(tabId, token) {
    const key = String(tabId);
    if (this.live.get(key) !== token) return;
    this.live.delete(key);
    delete this.records[key];
    await this.save();
    if (Object.keys(this.records).length === 0) await this.api.alarms.clear(ALARM);
  }
}

export function debuggerRescue(api) {
  let manager = managers.get(api);
  if (!manager) {
    manager = new Rescue(api);
    managers.set(api, manager);
    void manager.ready.catch(() => undefined);
  }
  return manager;
}
