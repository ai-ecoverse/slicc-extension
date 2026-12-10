import { randomBytes } from 'node:crypto';

const kinds = {
  d: 'new Worker(src);',
  s: 'new SharedWorker(src, "s" + p).port.start();',
  w: 'navigator.serviceWorker.register(src, { scope: "/wt/" + p + "/" }).catch(() => 0);',
  b: 'fetch(src, { cache: "no-store" }).then((r) => r.text()).then((t) => new Worker(URL.createObjectURL(new Blob([t], { type: "text/javascript" }))));',
  u: 'fetch(src, { cache: "no-store" }).then((r) => r.text()).then((t) => new Worker("data:text/javascript," + encodeURIComponent(t)));',
};

function script(mark, home) {
  return `const m = ${JSON.stringify(mark)};
const home = ${JSON.stringify(home)};
const auth = { authorization: "Bearer A" + m };
let n = 0;
const go = () => {
  n++;
  fetch("https://ordinary.test/wt/data?u=U" + m, { headers: auth, referrerPolicy: "no-referrer", cache: "no-store" }).then((r) => r.text()).catch(() => 0);
  fetch(home + "/wt/data?u=V" + m, { method: "POST", body: "P" + m, headers: auth, referrerPolicy: "no-referrer", cache: "no-store" }).then((r) => r.text()).catch(() => 0);
  fetch(home + "/wt/missing?u=M" + m, { cache: "no-store" }).catch(() => 0);
  console.log("L" + m);
  eval('console.log("E" + m)');
  new Function("m", 'console.warn("F" + m); console.error("Z" + m); console.info("I" + m); console.debug("J" + m)')(m);
  new Function("m", 'console.log({ k: "O" + m }); console.dir({ k: "D" + m }); console.table([{ k: "T" + m }]); console.count("C" + m); console.assert(false, "K" + m); console.trace("W" + m)')(m);
  setTimeout('console.log("S" + m)', 0);
  setTimeout(() => eval('throw new Error("X" + m)'), 0);
  new Function("m", 'Promise.reject(new Error("R" + m))')(m);
};
go();
setInterval(go, 700);
if (typeof Worker === "function" && self.name !== "n") try { new Worker(location.href, { name: "n" }); } catch {}
if (typeof skipWaiting === "function") self.addEventListener("install", () => self.skipWaiting());
self.onconnect = (e) => e.ports[0].start();
`;
}

const own = (m, c) =>
  `const m = ${JSON.stringify(m)}; setInterval(() => { eval('console.log("${c}" + m)'); new Function("m", 'console.log({ k: "${c}" + m })')(m); setTimeout(() => eval('throw new Error("${c}" + m)'), 0); }, 700);`;

const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

export function workerPages() {
  const marks = new Map();
  const hits = [];
  const mark = (p) => {
    if (!marks.has(p)) marks.set(p, `Q7${randomBytes(6).toString('hex')}`);
    return marks.get(p);
  };
  function handle(request, response, pathname, searchParams, host) {
    if (!pathname.startsWith('/wt/')) return false;
    const cors = {
      'access-control-allow-origin': request.headers.origin ?? '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST',
      'cache-control': 'no-store',
    };
    if (pathname === '/wt/data') {
      const u = searchParams.get('u') ?? '';
      hits.push({
        host,
        method: request.method,
        u,
        auth: request.headers.authorization ?? '',
        origin: request.headers.origin ?? '',
      });
      if (request.method === 'OPTIONS') {
        response.writeHead(204, cors).end();
        return true;
      }
      request.resume();
      response.writeHead(200, { 'content-type': 'text/plain', ...cors }).end(`B${u.slice(1)}`);
      return true;
    }
    if (pathname === '/wt/w.js') {
      const p = searchParams.get('p') ?? '';
      response
        .writeHead(200, {
          'content-type': 'text/javascript',
          'cache-control': 'no-store',
          'service-worker-allowed': '/',
        })
        .end(script(mark(p), `https://${host}`));
      return true;
    }
    if (pathname === '/wt/frame') {
      const p = searchParams.get('p') ?? '';
      const delay = Number(searchParams.get('dl') ?? 0);
      const start = kinds[searchParams.get('k') ?? ''] ?? '';
      const frames = searchParams
        .getAll('f')
        .map((src) => `<iframe src="${escape(src)}"></iframe>`)
        .join('');
      const head = `const p = ${JSON.stringify(p)}; const src = "/wt/w.js?p=" + encodeURIComponent(p);`;
      const later = (code) => (delay ? `setTimeout(() => { ${code} }, ${delay});` : code);
      const sd = kinds[searchParams.get('sd') ?? ''];
      const inner = sd
        ? `<iframe srcdoc="${escape(`<!doctype html><p>sd</p><script>${head} ${own(mark(p), 'N')} ${later(sd)}</script>`)}"></iframe>`
        : '';
      const mine = searchParams.get('g') === '1' ? own(mark(p), 'G') : '';
      const body = `<!doctype html><meta charset="utf-8"><title>wt</title><p>wt</p>${frames}${inner}<script>${head} ${mine} ${later(start)}</script>`;
      const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      if (searchParams.get('oac') === '1') headers['origin-agent-cluster'] = '?1';
      response.writeHead(200, headers).end(body);
      return true;
    }
    response.writeHead(404, cors).end();
    return true;
  }
  return { handle, marks, hits };
}
