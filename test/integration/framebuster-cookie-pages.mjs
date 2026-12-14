const onePixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64'
);

const secure = 'Secure; Path=/';
export const marker = 'mv-7f3a';
const value = (name) => `${name}=${marker}-${name}`;
const planted = {
  'www.example.com': [
    `${value('ex-none')}; ${secure}; SameSite=None`,
    `${value('ex-lax')}; ${secure}; SameSite=Lax`,
    `${value('ex-strict')}; ${secure}; SameSite=Strict`,
    `${value('ex-default')}; ${secure}`,
    `${value('ex-domain')}; ${secure}; SameSite=Lax; Domain=example.com`,
    `${value('ex-deep')}; Secure; Path=/fbc/deep; SameSite=Lax`,
    `${value('ex-hidden')}; ${secure}; SameSite=Lax; HttpOnly`,
  ],
  'api.example.com': [`${value('api-lax')}; ${secure}; SameSite=Lax`],
  'example.org': [
    `${value('org-none')}; ${secure}; SameSite=None`,
    `${value('org-lax')}; ${secure}; SameSite=Lax`,
  ],
};
const setting = {
  fresh: [
    `${value('ex-new')}; ${secure}; SameSite=Lax`,
    `${value('ex-newnone')}; ${secure}; SameSite=None`,
    `${value('ex-newdefault')}; ${secure}; Max-Age=600`,
  ],
  unset: [`ex-new=; ${secure}; SameSite=Lax; Max-Age=0`],
  plain: [`${value('ex-plainset')}; ${secure}; SameSite=Lax`],
  panel: [`${value('ex-panelset')}; ${secure}; SameSite=Lax`],
};

const names = (request) =>
  (request.headers.cookie ?? '')
    .split(/;\s*/)
    .filter(Boolean)
    .map((pair) => pair.split('=')[0])
    .sort();

const embedded = {
  'cross-origin-embedder-policy': 'credentialless',
  'cross-origin-resource-policy': 'cross-origin',
};

const docScript = `const names = (text) => text.split(/;\\s*/).filter(Boolean).map((pair) => pair.split('=')[0]).sort();
const echo = (url, init) => fetch(url, { credentials: 'include', cache: 'no-store', ...init }).then((r) => r.json()).then((j) => j.cookies, (e) => ({ error: e.name }));
const img = (src) => new Promise((resolve) => { const image = new Image(); image.onload = () => resolve(true); image.onerror = () => resolve(false); image.src = src; });
const worker = () => new Promise((resolve) => { try { const w = new Worker('/fbc/worker.js'); w.onmessage = ({ data }) => resolve(data); w.onerror = () => resolve({ error: 'worker' }); setTimeout(() => resolve({ error: 'timeout' }), 3000); } catch { resolve({ error: 'throw' }); } });
const here = location.hostname;
const sibling = 'https://api.example.com';
const cross = 'https://example.org';
const checks = { own: echo('/fbc/echo'), deep: echo('/fbc/deep/echo'), post: echo('/fbc/echo', { method: 'POST' }), omit: echo('/fbc/echo', { credentials: 'omit' }), sibling: echo(sibling + '/fbc/echo'), cross: echo(cross + '/fbc/echo'), img: img('/fbc/img?need=ex-lax'), worker: worker() };
Promise.all(Object.values(checks)).then((values) => {
  const results = Object.fromEntries(Object.keys(checks).map((key, at) => [key, values[at]]));
  parent.postMessage({ framebuster: 'cookies', signedIn: SERVER.includes('ex-lax'), host: here, path: location.pathname + location.search, server: SERVER, doc: names(document.cookie), results }, '*');
  if (GO) setTimeout(() => { location.href = GO; }, 50);
});`;

function page(response, body, headers) {
  response
    .writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    })
    .end(body);
  return true;
}

export function cookiePages() {
  const log = [];
  function handle(request, response, pathname, searchParams, host) {
    if (!pathname.startsWith('/fbc/')) return false;
    const cookies = names(request);
    log.push({ host, path: pathname, search: searchParams.toString(), cookies });
    const base = { 'cache-control': 'no-store' };
    if (pathname === '/fbc/set') {
      response
        .writeHead(200, {
          ...base,
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': planted[host] ?? [],
        })
        .end('<!doctype html><title>cookies</title><p>cookies set</p>');
      return true;
    }
    if (pathname === '/fbc/doc') {
      const headers = searchParams.has('frameable')
        ? { ...embedded }
        : { 'x-frame-options': 'DENY' };
      if (setting[searchParams.get('set')])
        headers['set-cookie'] = setting[searchParams.get('set')];
      const script = docScript
        .replaceAll('SERVER', JSON.stringify(cookies))
        .replaceAll('GO', JSON.stringify(searchParams.get('go') ?? ''));
      return page(
        response,
        `<!doctype html><title>cookies</title><p>${cookies.includes('ex-lax') ? 'signed in' : 'signed out'}</p><script>${script}</script>`,
        headers
      );
    }
    if (pathname === '/fbc/echo' || pathname === '/fbc/deep/echo') {
      response
        .writeHead(200, {
          ...base,
          'content-type': 'application/json',
          'access-control-allow-origin': request.headers.origin ?? '*',
          'access-control-allow-credentials': 'true',
          'cross-origin-resource-policy': 'cross-origin',
        })
        .end(JSON.stringify({ cookies }));
      return true;
    }
    if (pathname === '/fbc/img') {
      const need = searchParams.get('need');
      if (need && !cookies.includes(need)) {
        response.writeHead(404, base).end();
        return true;
      }
      response
        .writeHead(200, {
          ...base,
          'content-type': 'image/png',
          'cross-origin-resource-policy': 'cross-origin',
        })
        .end(onePixel);
      return true;
    }
    if (pathname === '/fbc/worker.js') {
      const body =
        "fetch('/fbc/echo', { credentials: 'include', cache: 'no-store' }).then((r) => r.json()).then((j) => postMessage(j.cookies), (e) => postMessage({ error: e.name }));";
      response
        .writeHead(200, {
          ...base,
          'content-type': 'text/javascript; charset=utf-8',
          ...embedded,
        })
        .end(body);
      return true;
    }
    if (pathname === '/fbc/redirect') {
      response.writeHead(302, { ...base, location: searchParams.get('to') ?? '/fbc/doc' }).end();
      return true;
    }
    return false;
  }
  return { handle, log };
}
