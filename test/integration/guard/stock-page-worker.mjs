import { setImmediate as turn } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import puppeteer, { ExtensionTransport } from 'puppeteer-core';

let sequence = 0;
const pending = new Map();
const listeners = new Set();
const errors = [];
process.on('unhandledRejection', (error) => errors.push(String(error?.message ?? error)));
function debuggerCall(method, params, sessionId) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ id, method, params, sessionId });
  });
}
globalThis.chrome = {
  debugger: {
    attach: () => debuggerCall('attach'),
    detach: () => debuggerCall('detach'),
    sendCommand: (source, method, params) => debuggerCall(method, params, source.sessionId),
    onEvent: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  },
};
let browser;
let page;
async function act(op, value) {
  if (op === 'connect') {
    const transport = await ExtensionTransport.connectTab(1);
    browser = await puppeteer.connect({ transport, protocolTimeout: 10000 });
    const pages = await browser.pages();
    if (pages.length !== 1) throw new Error(`stock transport returned ${pages.length} pages`);
    [page] = pages;
  } else if (op === 'goto') {
    await page.goto(value, { timeout: 15000 });
  } else if (op === 'evaluate') {
    return page.evaluate(`(${value.source})(...${JSON.stringify(value.args)})`);
  } else if (op === 'screens') {
    return browser.screens();
  } else if (op === 'clean') {
    await turn();
    return errors;
  } else if (op === 'close') await browser?.disconnect();
}
parentPort.on('message', (packet) => {
  if (packet.event) {
    const { method, params, sessionId } = packet.event;
    for (const listener of listeners) listener({ tabId: 1, sessionId }, method, params);
  } else if (packet.op) {
    act(packet.op, packet.value).then(
      (result) => parentPort.postMessage({ reply: packet.id, result }),
      (error) =>
        parentPort.postMessage({
          reply: packet.id,
          error: `stock ${packet.op}: ${String(error?.message ?? error)}`,
        })
    );
  } else {
    const waiter = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) waiter?.reject(new Error(packet.error));
    else waiter?.resolve(packet.result);
  }
});
