import { randomBytes } from 'node:crypto';

const starts = {
  script: 'new Worker(src);',
  blob: 'fetch(src, { cache: "no-store" }).then((r) => r.text()).then((t) => new Worker(URL.createObjectURL(new Blob([t], { type: "text/javascript" }))));',
};

function script(mark) {
  return `const m = ${JSON.stringify(mark)};
const go = () => {
  fetch("https://ordinary.test/wt/data?u=U" + m, { headers: { authorization: "Bearer A" + m }, referrerPolicy: "no-referrer", cache: "no-store" }).then((r) => r.text()).catch(() => 0);
  new Function("m", 'console.log("L" + m)')(m);
  setTimeout(() => eval('throw new Error("X" + m)'), 0);
};
go();
setInterval(go, 500);
`;
}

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
    const headers = {
      'access-control-allow-origin': request.headers.origin ?? '*',
      'access-control-allow-headers': 'authorization',
      'cache-control': 'no-store',
    };
    if (pathname === '/wt/data') {
      const u = searchParams.get('u') ?? '';
      if (request.method !== 'OPTIONS')
        hits.push({ host, u, auth: request.headers.authorization ?? '' });
      response
        .writeHead(request.method === 'OPTIONS' ? 204 : 200, {
          'content-type': 'text/plain',
          ...headers,
        })
        .end(request.method === 'OPTIONS' ? '' : `B${u.slice(1)}`);
      return true;
    }
    if (pathname === '/wt/w.js') {
      response
        .writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
        .end(script(mark(searchParams.get('p') ?? '')));
      return true;
    }
    if (pathname === '/wt/frame') {
      const p = searchParams.get('p') ?? '';
      const start = starts[searchParams.get('k') ?? ''] ?? '';
      const delay = Math.min(Number(searchParams.get('dl') ?? 0), 10000);
      const frames = searchParams
        .getAll('f')
        .map((src) => `<iframe src="${escape(src)}"></iframe>`)
        .join('');
      const body = `<!doctype html><meta charset="utf-8"><title>wt</title>${frames}<script>const src = "/wt/w.js?p=" + ${JSON.stringify(encodeURIComponent(p))}; setTimeout(() => { ${start} }, ${delay});</script>`;
      response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(body);
      return true;
    }
    response.writeHead(404, headers).end();
    return true;
  }
  return { handle, marks, hits };
}
