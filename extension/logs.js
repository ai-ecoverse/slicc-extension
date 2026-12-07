const countLimit = 32;
const byteLimit = 1024 * 1024;

class Subscribers {
  constructor(stream) {
    this.clients = new Map();
    this.stream = stream;
  }

  async switch(session, enable, forward) {
    if (!enable) {
      this.clients.delete(session);
      return this.clients.size ? {} : forward();
    }
    const generation = {};
    this.clients.set(session, generation);
    this.stream.enabling++;
    try {
      const reply = await forward();
      generation.live = true;
      return reply;
    } finally {
      this.stream.enabling--;
      if (!generation.live && this.clients.get(session) === generation)
        this.clients.delete(session);
    }
  }

  recipients() {
    return this.stream.enabling
      ? []
      : [...this.clients].filter(([, generation]) => generation.live);
  }
}

export class PageLogs {
  constructor() {
    this.enabling = 0;
    this.frames = 0;
    this.unplacedSwaps = new Set();
    this.protectedTargets = new Map();
    this.Log = new Subscribers(this);
    this.Console = new Subscribers(this);
    this.count = 0;
    this.bytes = 0;
    this.reads = 0;
  }

  reserve(params) {
    if (this.count >= countLimit) return;
    const bytes = JSON.stringify(params).length * 2;
    if (this.bytes + bytes > byteLimit) return;
    this.count++;
    this.bytes += bytes;
    return () => {
      this.count--;
      this.bytes -= bytes;
    };
  }

  detach(session) {
    this.Log.clients.delete(session);
    this.Console.clients.delete(session);
  }
}
