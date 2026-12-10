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
const go = () => {
  fetch("https://ordinary.test/wt/data?u=U" + m, { headers: auth, referrerPolicy: "no-referrer", cache: "no-store" }).then((r) => r.text()).catch(() => 0);
  fetch(home + "/wt/data?u=V" + m, { method: "POST", body: "P" + m, headers: auth, referrerPolicy: "no-referrer", cache: "no-store" }).then((r) => r.text()).catch(() => 0);
  console.log("L" + m);
};
go();
setInterval(go, 500);
if (typeof Worker === "function" && self.name !== "n") try { new Worker(location.href, { name: "n" }); } catch {}
if (typeof skipWaiting === "function") self.addEventListener("install", () => self.skipWaiting());
self.onconnect = (e) => e.ports[0].start();
`;
}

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
      const start = kinds[searchParams.get('k') ?? ''] ?? '';
      const frames = searchParams
        .getAll('f')
        .map((src) => `<iframe src="${src.replaceAll('"', '&quot;')}"></iframe>`)
        .join('');
      const body = `<!doctype html><meta charset="utf-8"><title>wt</title><p>wt</p>${frames}<script>const p = ${JSON.stringify(p)}; const src = "/wt/w.js?p=" + encodeURIComponent(p); ${start}</script>`;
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
