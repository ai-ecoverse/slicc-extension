import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer as createPlainServer } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { extId } from './extension-page.mjs';
import { cookiePages } from './framebuster-cookie-pages.mjs';
import { workerPages } from './worker-pages.mjs';

export function certificate(dir) {
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=slicc-extension-test',
    '-keyout',
    key,
    '-out',
    cert,
  ]);
  return Promise.all([readFile(key), readFile(cert)]).then(([k, c]) => ({ key: k, cert: c }));
}

function listen(tls, handler) {
  const server = tls ? createServer(tls, handler) : createPlainServer(handler);
  const sockets = new Set();
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        upgrade(handler) {
          server.on('upgrade', (request, socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            handler(request, socket);
          });
        },
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.closeAllConnections();
            server.close(done);
          }),
      });
    });
  });
}

const panelOrigin = `chrome-extension://${extId}`;
const said = {
  follower: { type: 'slicc-seven-panel', role: 'follower', stalled: false, skew: false },
  'wrong-type': { type: 'slicc-seven-other', role: 'follower' },
};
const sevenPage = (message) =>
  `<!doctype html><title>seven</title><p>seven os</p><script>if (parent !== window) parent.postMessage(${JSON.stringify(message)}, ${JSON.stringify(panelOrigin)});</script>`;

function html(response, body, headers = {}) {
  response
    .writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    })
    .end(body);
  return true;
}

function seven(request, response, pathname, searchParams) {
  const host = (request.headers.host ?? '').split(':')[0];
  const cookies = request.headers.cookie ?? '';
  const says = /(?:^|; )seven-says=([\w-]+)/.exec(cookies)?.[1] ?? 'follower';
  if (host === 'other.test' && pathname === '/seven-elsewhere') {
    return html(response, sevenPage(said.follower));
  }
  if (host !== 'www.sliccy.ai') return false;
  if (pathname === '/7') {
    response.writeHead(301, { location: '/7/', 'cache-control': 'no-store' }).end();
    return true;
  }
  if (
    pathname === '/os/' &&
    says === 'elsewhere' &&
    request.headers['sec-fetch-dest'] === 'iframe'
  ) {
    response
      .writeHead(302, {
        location: 'https://other.test/seven-elsewhere',
        'cache-control': 'no-store',
      })
      .end();
    return true;
  }
  if (pathname === '/os/' || pathname === '/7/') {
    const framers = cookies.includes('seven-refuses=1') ? "'self'" : `'self' ${panelOrigin}`;
    return html(response, sevenPage(said[says] ?? said.follower), {
      'content-security-policy': `frame-ancestors ${framers}`,
      'x-frame-options': 'SAMEORIGIN',
    });
  }
  if (pathname.startsWith('/preview/')) {
    return html(response, '<!doctype html><title>preview</title><p>agent html</p>');
  }
  return false;
}

function probes(response, pathname, searchParams) {
  const to = JSON.stringify(searchParams.get('url') ?? 'https://upstream.test/hello');
  if (pathname === '/early') {
    const script = `globalThis.__early = fetch(${to}).then(async (r) => ({ ok: true, status: r.status, text: await r.text() }), (e) => ({ ok: false, name: e.name }));`;
    return html(
      response,
      `<!doctype html><html><head><script>${script}</script><title>early</title></head><body>early</body></html>`
    );
  }
  return false;
}

const framebusterPolicies = {
  open: {},
  deny: { 'x-frame-options': 'DENY' },
  none: { 'content-security-policy': "frame-ancestors 'none'; script-src 'nonce-n'" },
  kept: { 'x-frame-options': 'DENY', 'content-security-policy': "script-src 'nonce-n'" },
  split: { 'content-security-policy': ["script-src 'nonce-n'", "FRAME-ANCESTORS 'none'"] },
};

const probeScript = `addEventListener('message', ({ source, data }) => { if (source !== parent || data?.ask !== 'oai') return; parent.postMessage({ probe: true, href: location.href, oai: Boolean(document.oai && document.oai.annotation) }, '*'); });`;

const cookieNames = (request) =>
  (request.headers.cookie ?? '')
    .split(/;\s*/)
    .filter(Boolean)
    .map((pair) => pair.split('=')[0])
    .sort();

const kitScript = `const names = (text) => text.split(/;\\s*/).filter(Boolean).map((pair) => pair.split('=')[0]).sort();
const img = (src) => new Promise((resolve) => { const image = new Image(); image.onload = () => resolve(true); image.onerror = () => resolve(false); image.src = src; });
const script = (src, name) => new Promise((resolve) => { const element = document.createElement('script'); element.onload = () => resolve(globalThis[name] === true); element.onerror = () => resolve(false); element.src = src; document.head.append(element); });
const font = (src) => new FontFace('kit', 'url(' + src + ')').load().then(() => true, () => false);
const frame = (src, credentialless) => new Promise((resolve) => { const element = document.createElement('iframe'); if (credentialless) element.credentialless = true; addEventListener('message', ({ source, data }) => { if (source === element.contentWindow && data?.framebuster) resolve(true); }); element.src = src; document.body.append(element); setTimeout(() => resolve(false), 3000); });
const worker = (src) => new Promise((resolve) => { try { const running = new Worker(src); running.onmessage = ({ data }) => resolve(data === 'up'); running.onerror = () => resolve(false); setTimeout(() => resolve(false), 3000); } catch { resolve(false); } });
const echo = (src) => fetch(src, { credentials: 'include' }).then((response) => response.json(), (error) => ({ error: error.name }));
const cross = 'https://ordinary.test/framebuster-kit/';
const checks = { img: img(cross + 'img'), imgCorp: img(cross + 'img?corp=1'), imgCookie: img(cross + 'img?need=fb-none'), imgOwnCookie: img('/framebuster-kit/img?need=fb-none'), script: script(cross + 'script.js?name=__kitScript', '__kitScript'), font: font(cross + 'font'), frame: frame('https://ordinary.test/framebuster/open'), frameCredentialless: frame('https://ordinary.test/framebuster/open', true), worker: worker('/framebuster-kit/worker.js'), fetchOwn: echo('/framebuster-kit/echo'), fetchCross: echo(cross + 'echo') };
Promise.all(Object.values(checks)).then((values) => { const results = Object.fromEntries(Object.keys(checks).map((key, at) => [key, values[at]])); parent.postMessage({ framebuster: 'kit', href: location.href, crossOriginIsolated, server: SERVER, doc: names(document.cookie), results }, '*'); });`;

let kitFont;
async function fontBytes() {
  const root = new URL('../../node_modules/playwright-core/lib/', import.meta.url);
  const found = (await readdir(root, { recursive: true })).find((name) => name.endsWith('.ttf'));
  return found ? readFile(new URL(found, root)) : null;
}

function framebusterKit(request, response, pathname, searchParams) {
  const asked = /^\/framebuster-kit\/([\w.-]+)$/.exec(pathname)?.[1];
  if (!asked) return false;
  const cookies = cookieNames(request);
  const base = { 'cache-control': 'no-store' };
  if (asked === 'set-cookies') {
    response
      .writeHead(200, {
        ...base,
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': [
          'fb-none=1; Secure; SameSite=None; Path=/',
          'fb-lax=1; Secure; SameSite=Lax; Path=/',
        ],
      })
      .end('<!doctype html><title>cookies</title><p>cookies set</p>');
    return true;
  }
  if (asked === 'img') {
    const need = searchParams.get('need');
    if (need && !cookies.includes(need)) {
      response.writeHead(404, base).end();
      return true;
    }
    const corp = searchParams.has('corp') ? { 'cross-origin-resource-policy': 'cross-origin' } : {};
    response.writeHead(200, { ...base, ...corp, 'content-type': 'image/png' }).end(onePixel);
    return true;
  }
  if (asked === 'script.js') {
    const name = JSON.stringify(searchParams.get('name') ?? '__kitScript');
    response
      .writeHead(200, { ...base, 'content-type': 'text/javascript; charset=utf-8' })
      .end(`globalThis[${name}] = true;`);
    return true;
  }
  if (asked === 'worker.js') {
    response
      .writeHead(200, { ...base, 'content-type': 'text/javascript; charset=utf-8' })
      .end("postMessage('up');");
    return true;
  }
  if (asked === 'font') {
    kitFont ??= fontBytes();
    kitFont.then((bytes) => {
      if (!bytes) return response.writeHead(404, base).end();
      response
        .writeHead(200, { ...base, 'content-type': 'font/ttf', 'access-control-allow-origin': '*' })
        .end(bytes);
    });
    return true;
  }
  if (asked === 'echo') {
    response
      .writeHead(200, {
        ...base,
        'content-type': 'application/json',
        'access-control-allow-origin': request.headers.origin ?? '*',
        'access-control-allow-credentials': 'true',
      })
      .end(JSON.stringify({ cookies }));
    return true;
  }
  return false;
}

const ownIsolation = (value, corp) => ({
  'cross-origin-embedder-policy': value,
  ...(corp === 'none' ? {} : { 'cross-origin-resource-policy': 'cross-origin' }),
});

function framebusterSigned(request, response, pathname, searchParams) {
  const coep = searchParams.get('coep');
  const policy = coep
    ? ownIsolation(coep, searchParams.get('corp'))
    : { 'x-frame-options': 'DENY' };
  const cookies = cookieNames(request);
  if (pathname === '/framebuster/kit') {
    return html(
      response,
      `<!doctype html><title>kit</title><p>kit</p><script>${kitScript.replace('SERVER', JSON.stringify(cookies))}</script>`,
      policy
    );
  }
  if (pathname === '/framebuster/signed') {
    const signedIn = cookies.includes('fb-none');
    const report = `parent.postMessage({ framebuster: 'signed', href: location.href, signedIn: ${signedIn}, server: ${JSON.stringify(cookies)}, doc: document.cookie.split(/;\\s*/).filter(Boolean).map((pair) => pair.split('=')[0]).sort() }, '*');`;
    return html(
      response,
      `<!doctype html><title>signed</title><p>${signedIn ? 'signed in' : 'signed out'}</p><script>${report}</script>`,
      policy
    );
  }
  if (pathname === '/framebuster-isolated') {
    return html(response, '<!doctype html><title>isolated</title><p>isolated</p>', {
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    });
  }
  return false;
}

const biosDir = new URL('fixtures/slicc-bios/', import.meta.url);
let biosPin;

function biosWorker(request, response, pathname) {
  const host = (request.headers.host ?? '').split(':')[0];
  if (host !== 'www.sliccy.ai' || !pathname.startsWith('/7/')) return false;
  const name = pathname.slice('/7/'.length);
  if (name === 'packages/package-lock.json') {
    const integrity =
      'sha512-N23JN4G1MuuLtAWPs5oClx8O8VzPHXIPr+3VApLAKOV8SCuZNy5q3Si+Rr8x2PmCdA74j+iskZkXTTjXt3i/OA==';
    response
      .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(
        JSON.stringify({
          lockfileVersion: 3,
          packages: { 'node_modules/@ai-ecoverse/slicc-browsers': { integrity } },
        })
      );
    return true;
  }
  if (!/^(sw\.js|sw\/[\w-]+\.js)$/.test(name)) return false;
  biosPin ??= readFile(new URL('pin.json', biosDir), 'utf8').then((text) => JSON.parse(text));
  void biosPin.then(async ({ files }) => {
    if (!Object.hasOwn(files, name)) return response.writeHead(404).end();
    const body = await readFile(new URL(name, biosDir));
    response
      .writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        ...(name === 'sw.js' ? { 'service-worker-allowed': '/' } : {}),
      })
      .end(body);
  });
  return true;
}

function framebusterFixture(response, pathname, searchParams) {
  const probe = /^\/framebuster\/(probe|plainprobe)$/.exec(pathname)?.[1];
  if (probe) {
    return html(
      response,
      `<!doctype html><title>${probe}</title><script>${probeScript}</script><p id="target">${probe}</p>`,
      probe === 'probe' ? { 'x-frame-options': 'DENY' } : {}
    );
  }
  if (pathname === '/framebuster-nest') {
    const src = JSON.stringify(searchParams.get('src') ?? '/');
    return html(
      response,
      `<!doctype html><title>nest</title><script>addEventListener('message', ({ data }) => parent.postMessage(data, '*'));</script><iframe src=${src}></iframe>`
    );
  }
  if (pathname === '/framebuster/go') {
    return html(
      response,
      `<!doctype html><title>go</title><script>addEventListener('message', ({ source, data }) => { if (source === parent && typeof data?.go === 'string') location.href = data.go; }); parent.postMessage({ framebuster: 'go', href: location.href }, '*');</script>`,
      { 'x-frame-options': 'DENY' }
    );
  }
  const name = /^\/framebuster\/(\w+)$/.exec(pathname)?.[1];
  const policy = framebusterPolicies[name];
  if (!policy) return false;
  const report = `parent.postMessage({ framebuster: ${JSON.stringify(name)}, href: location.href, unsafe: globalThis.__unsafe === true }, '*');`;
  return html(
    response,
    `<!doctype html><title>${name}</title><script>globalThis.__unsafe = true;</script><script nonce="n">${report}</script><p>${name}</p>`,
    policy
  );
}

const onePixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64'
);

export async function pages(tls) {
  const html = await readFile(new URL('page/index.html', import.meta.url));
  const probe = await readFile(new URL('page/probe.html', import.meta.url));
  const version = await readFile(new URL('page/version.html', import.meta.url));
  const frames = await readFile(new URL('page/frames.html', import.meta.url));
  const seen = [];
  const refusedLoads = new Map();
  const workers = workerPages();
  const cookieSites = cookiePages();
  const handle = (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'https://vault.sliccy.ai');
    seen.push({
      host: (request.headers.host ?? '').split(':')[0],
      path: pathname,
      search: searchParams.toString(),
    });
    if (workers.handle(request, response, pathname, searchParams, seen.at(-1).host)) return;
    if (cookieSites.handle(request, response, pathname, searchParams, seen.at(-1).host)) return;
    if (biosWorker(request, response, pathname)) return;
    if (framebusterKit(request, response, pathname, searchParams)) return;
    if (framebusterSigned(request, response, pathname, searchParams)) return;
    if (framebusterFixture(response, pathname, searchParams)) return;
    if (probes(response, pathname, searchParams)) return;
    if (seven(request, response, pathname, searchParams)) return;
    if (pathname === '/strict-csp')
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "script-src 'self'",
        })
        .end('<!doctype html><title>strict CSP</title><body>strict CSP</body>');
    if (pathname === '/page-version')
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(version);
    if (pathname.startsWith('/controller/')) {
      request.socket.destroy();
      return;
    }
    if (pathname === '/linked' || pathname === '/handoff') {
      const n = searchParams.get('n') ?? '';
      const link = [
        `<https://upstream.test/handoff-${n}>; rel="https://www.sliccy.ai/rel/handoff"; title="handoff ${n}"`,
        `</catalog-${n}.json>; rel="ai-catalog"`,
      ].join(', ');
      return response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', link })
        .end(html);
    }
    if (pathname === '/.well-known/ai-catalog.json') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end('{"apis":[]}');
    }
    if (pathname === '/llms.txt') {
      return response.writeHead(200, { 'content-type': 'text/plain' }).end('# llms');
    }
    if (/^\/(auth\/callback|oauth\/mcp-callback|landing)(\/|$)/.test(pathname)) {
      return response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(`<!doctype html><title>callback</title><p>signed in at ${request.url}</p>`);
    }
    if (pathname === '/noise') {
      const size = Math.min(Number(searchParams.get('size') ?? '0'), 8 * 1024 * 1024);
      return response
        .writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        })
        .end(randomBytes(size));
    }
    if (pathname === '/hop') {
      const mark = `S3CR3T${[...(searchParams.get('n') ?? '')].reverse().join('')}`;
      const base = {
        seven: 'https://seven.sliccy.ai/auth/callback',
        vault: 'https://vault.sliccy.ai/oauth/mcp-callback',
        ordinary: 'https://ordinary.test/landing',
      }[searchParams.get('to') ?? 'ordinary'];
      const to = {
        fragment: `${base}?nonce=n#access_token=${mark}&token_type=bearer`,
        query: `${base}?code=${mark}&state=${mark}`,
        path: `${base}/${mark}`,
      }[searchParams.get('form') ?? 'query'];
      const body = `<!doctype html><title>hop</title><p>${to}</p>`;
      const how = searchParams.get('how') ?? 'location';
      const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      const relative = {
        scheme: to.replace(/^https:/, ''),
        backslash: `/\\${to.slice('https://'.length)}`,
        tab: `//${to.slice(8, 11)}\t${to.slice(11)}`,
        path: to.slice(new URL(to).origin.length),
      }[how];
      if (relative !== undefined) {
        return response.writeHead(302, { ...headers, location: relative }).end(body);
      }
      if (how === 'location')
        return response.writeHead(302, { ...headers, location: to }).end(body);
      if (how === 'link')
        return response.writeHead(200, { ...headers, link: `<${to}>; rel="next"` }).end(body);
      return response.writeHead(200, { ...headers, refresh: `0; url=${to}` }).end(body);
    }
    if (pathname === '/moved') {
      const n = searchParams.get('n') ?? '';
      const host = searchParams.get('to') === 'vault' ? 'vault.sliccy.ai' : 'other.test';
      return response
        .writeHead(301, {
          location: `https://${host}/bounce?n=${n}`,
          'set-cookie': `moved=S3CR3T${[...n].reverse().join('')}; Secure; SameSite=None; Path=/`,
          'cache-control': 'max-age=3600',
        })
        .end();
    }
    if (pathname === '/bounce') {
      const mark = `S3CR3T${[...(searchParams.get('n') ?? '')].reverse().join('')}`;
      return response
        .writeHead(302, {
          location: `https://ordinary.test/landing?code=${mark}`,
          'set-cookie': `bounce=${mark}; Secure; SameSite=None; Path=/`,
          'cache-control': 'no-store',
        })
        .end();
    }
    if (pathname === '/binary-stream') {
      const marker = binaryMarker(searchParams);
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.write(Buffer.from([0xff, 0xfe, 0]));
      const buffered = searchParams.get('buffered') === '1';
      const split = searchParams.get('split');
      if (split) {
        const at = marker.indexOf('://') + 5;
        const first = marker.subarray(0, at);
        const last = marker.subarray(at);
        if (split === 'buffered') response.write(first);
        else setTimeout(() => response.write(first), 500);
        setTimeout(() => response.end(last), 1000);
        return;
      }
      if (buffered) response.write(marker);
      setTimeout(() => response.end(buffered ? undefined : marker), 500);
      return;
    }
    if (pathname === '/payload') {
      const mark = `S3CR3T${[...(searchParams.get('n') ?? '')].reverse().join('')}`;
      const base = {
        seven: 'https://seven.sliccy.ai/auth/callback',
        vault: 'https://vault.sliccy.ai/oauth/mcp-callback',
        ordinary: 'https://ordinary.test/landing',
      }[searchParams.get('to') ?? 'ordinary'];
      const user = Number(searchParams.get('user') ?? 0);
      const shown = user ? base.replace('://', `://${'a'.repeat(user)}@`) : base;
      return response
        .writeHead(200, {
          'content-type': searchParams.get('type') ?? 'application/octet-stream',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        })
        .end(
          Buffer.concat([
            Buffer.from(searchParams.get('bin') ? [0xff, 0xfe, 0] : []),
            Buffer.from(`start ${shown}?code=${mark} end`),
          ])
        );
    }
    if (pathname === '/signin') {
      const mark = `S3CR3T${[...(searchParams.get('n') ?? '')].reverse().join('')}`;
      const base = {
        seven: 'https://seven.sliccy.ai/auth/callback',
        vault: 'https://vault.sliccy.ai/oauth/mcp-callback',
        ordinary: 'https://ordinary.test/landing',
      }[searchParams.get('to') ?? 'ordinary'];
      const to = {
        fragment: `${base}?nonce=n#access_token=${mark}&token_type=bearer&expires_in=86399`,
        query: `${base}?code=${mark}&state=${mark}`,
        path: `${base}/${mark}`,
      }[searchParams.get('form') ?? 'query'];
      return response.writeHead(302, { location: to }).end();
    }
    if (pathname === '/seal-control') {
      return response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<!doctype html><title>marker</title><script src="/seal-resource.js"></script>');
    }
    if (pathname === '/seal-resource.js') {
      return response
        .writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
        .end('globalThis.__sealControl = true;');
    }
    if (pathname === '/refused-hop') {
      return response
        .writeHead(302, { location: refusedLoads.get(searchParams.get('n')) ?? '/' })
        .end();
    }
    if (pathname === '/labelled-sheet') {
      const n = (searchParams.get('n') ?? '').replace(/\W/g, '');
      const notes = [
        ['sourceURL', searchParams.get('label')],
        ['sourceMappingURL', searchParams.get('map')],
      ]
        .filter(([, value]) => value !== null)
        .map(([name, value]) => `/*# ${name}=${value} */\n`)
        .join('');
      const jar = (searchParams.get('jar') ?? '').replace(/\W/g, '');
      const mapped = searchParams.has('smap')
        ? { sourcemap: `theme.css.map?k=MAPMARK${[...n].reverse().join('')}` }
        : {};
      return response
        .writeHead(200, {
          'content-type': 'text/css; charset=utf-8',
          'cache-control': 'no-store',
          ...(jar
            ? {
                'set-cookie': `sheetjar=JARMARK${[...jar].reverse().join('')}; Secure; SameSite=None; Path=/`,
              }
            : {}),
          ...mapped,
        })
        .end(`.labelled-${n} { color: rgb(1, 2, 3) }\n${notes}`);
    }
    if (pathname === '/labelled-page') {
      const n = (searchParams.get('n') ?? '').replace(/\W/g, '');
      const attribute = (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      const links = searchParams
        .getAll('href')
        .map((href) => `<link rel="stylesheet" href="${attribute(href)}">`)
        .join('');
      const frame = searchParams.get('frame');
      const child = frame === null ? '' : `<iframe src="${attribute(frame)}"></iframe>`;
      return response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(
          `<!doctype html><title>labelled</title>${links}<style>.marker-${n} { color: blue }</style><p class="labelled-${n} marker-${n}">${n}</p>${child}`
        );
    }
    if (pathname === '/protected-sheet-frame') {
      const n = (searchParams.get('n') ?? '').replace(/\W/g, '');
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `framejar=FRAMECOOKIE${n}; Secure; SameSite=None; Path=/`,
        })
        .end(
          `<!doctype html><title>protected</title><link rel="stylesheet" href="/labelled-sheet?n=${n}frame"><style>.frameinline-${n} { color: red }</style><script>globalThis.__frameScript = 'FRAMESCRIPT${n}';</script><p class="frameinline-${n} labelled-${n}frame">FRAMEDOM${n}</p>`
        );
    }
    if (pathname === '/redirect') {
      const to = searchParams.get('to') ?? '/';
      const mark = searchParams.get('mark');
      const marked =
        mark === null
          ? to
          : `${to}${to.includes('?') ? '&' : '?'}code=HOPMARK${[...mark].reverse().join('')}`;
      return response
        .writeHead(302, {
          location: marked,
          'cache-control': 'no-store',
        })
        .end();
    }
    if (pathname === '/marker') {
      const page =
        '<!doctype html><meta charset="utf-8"><title>marker</title><script>' +
        'window.__sliccDoc=location.hostname==="vault.sliccy.ai"?"protected":"ordinary";' +
        'window.__sliccRestored=false;window.__sliccRestoredAt=0;' +
        'addEventListener("pageshow",function(e){window.__sliccRestored=e.persisted===true;if(e.persisted)window.__sliccRestoredAt=Date.now();});' +
        '</script>';
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        })
        .end(page);
    }
    if (pathname === '/shared-frame') {
      const n = searchParams.get('n') ?? '';
      const delay = Number(searchParams.get('delay') ?? 0);
      const page = `<!doctype html><title>shared</title><style>.top-${n} { color: blue }</style><p class="top-${n}">top-${n}</p><iframe src="https://other.test/frame-body?who=plain&n=${n}&styled"></iframe><iframe sandbox src="https://${searchParams.has('opaque') ? 'ordinary.test' : 'vault.sliccy.ai'}/frame-body?who=frame-secret&delay=${delay}&n=${n}&styled"></iframe>`;
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
    }
    if (pathname === '/frame-body') {
      const name = `${searchParams.get('who')}-${searchParams.get('n')}`;
      const styled = searchParams.has('styled') ? ` class="${name}"` : '';
      const body = `<!doctype html><title>body</title><style>.${name} { color: red }</style><p${styled}>${name}</p>`;
      const send = () =>
        response
          .writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          .end(body);
      setTimeout(send, Math.min(Number(searchParams.get('delay') ?? 0), 10000));
      return;
    }
    if (pathname === '/document-frameset') {
      const src = JSON.stringify(searchParams.get('src') ?? '/');
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        .end(
          `<!doctype html><html><head><title>frame</title></head><frameset cols="*"><frame src=${src}></frameset></html>`
        );
    }
    if (pathname === '/frame') {
      const src = JSON.stringify(searchParams.get('src') ?? '/');
      const page = `<!doctype html><title>frame</title><iframe src=${src}></iframe>`;
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
    }
    if (pathname === '/page-api-doc') {
      const who = searchParams.get('who') ?? 'doc';
      const sandboxed = searchParams.get('sandbox') === '1';
      const page = `<!doctype html><meta charset="utf-8"><title>${who}</title><body data-who="${who}"><p>${who}</p></body>`;
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      };
      if (sandboxed) {
        headers['content-security-policy'] =
          'sandbox allow-scripts allow-forms allow-popups allow-modals';
      }
      return response.writeHead(200, headers).end(page);
    }
    if (pathname === '/page-api-opener') {
      const child = searchParams.get('child') ?? '/?n=child';
      const flags =
        searchParams.get('flags') ?? 'allow-scripts allow-forms allow-popups allow-modals';
      const page = `<!doctype html><meta charset="utf-8"><title>opener</title><body><iframe id="child" sandbox="${flags}" src="${child}"></iframe></body>`;
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        .end(page);
    }
    const cors = {
      'access-control-allow-origin': request.headers.origin ?? '*',
      'access-control-allow-credentials': 'true',
    };
    if (pathname === '/data') {
      return response
        .writeHead(200, { 'content-type': 'text/plain', ...cors })
        .end(`real-${searchParams.get('n') ?? ''}`);
    }
    if (pathname === '/img') {
      return response.writeHead(200, { 'content-type': 'image/png', ...cors }).end(onePixel);
    }
    if (pathname === '/auth') {
      if (request.headers.authorization === `Basic ${btoa('u:p')}`) {
        return response.writeHead(200, { 'content-type': 'text/plain', ...cors }).end('authed');
      }
      return response
        .writeHead(401, {
          'www-authenticate': 'Basic realm="slicc"',
          'content-type': 'text/plain',
          ...cors,
        })
        .end('denied');
    }
    if (pathname === '/cookie') {
      return response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': `${searchParams.get('name') ?? 'jar'}=secret; Secure; SameSite=None; Path=/`,
        })
        .end(html);
    }
    const named = { '/probe': probe, '/frames': frames };
    const page = pathname === '/' && searchParams.has('frames') ? '/frames' : pathname;
    const body = named[page] ?? html;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  };
  const server = await listen(tls, handle);
  const plain = await listen(undefined, handle);
  server.upgrade(binaryEcho);
  return {
    ...server,
    plainPort: plain.port,
    close: () => Promise.all([server.close(), plain.close()]),
    seen,
    refusedLoads,
    workers,
    cookieLog: cookieSites.log,
  };
}

function binaryMarker(params) {
  const host = params.get('to') === 'protected' ? 'vault.sliccy.ai' : 'ordinary.test';
  return Buffer.from(`start https://${host}/landing?code=BINARY${params.get('n')} end`);
}

function binaryEcho(request, socket) {
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !request.url.startsWith('/binary-echo')) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const opcode = pending[0] & 15;
      const size = pending[1] & 127;
      if (size > 125 || !(pending[1] & 128)) {
        socket.destroy();
        return;
      }
      if (pending.length < size + 6) return;
      const body = Buffer.from(pending.subarray(6, size + 6));
      for (let at = 0; at < size; at++) body[at] ^= pending[2 + (at % 4)];
      pending = pending.subarray(size + 6);
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      socket.write(Buffer.concat([Buffer.from([0x82, body.length]), body]));
    }
  });
  socket.on('error', () => socket.destroy());
}

function collect(request) {
  return new Promise((resolve) => {
    const parts = [];
    request.on('data', (part) => parts.push(part));
    request.on('end', () => resolve(Buffer.concat(parts)));
  });
}

async function stream(response, progress) {
  const chunk = Buffer.alloc(64 * 1024, 7);
  response.writeHead(200, { 'content-type': 'application/octet-stream' });
  progress.sent = 0;
  progress.done = false;
  progress.closed = false;
  response.on('close', () => {
    progress.closed = true;
  });
  for (let i = 0; i < 8192 && !response.destroyed; i++) {
    progress.sent += chunk.length;
    if (!response.write(chunk)) await new Promise((resolve) => response.once('drain', resolve));
  }
  progress.done = !response.destroyed;
  response.end();
}

export async function upstream(tls) {
  const seen = [];
  const progress = {};
  const routes = {
    '/hello': (response) =>
      response
        .writeHead(200, {
          'content-type': 'text/plain',
          'x-upstream': 'exposed',
          'cache-control': 'no-store',
        })
        .end('hello from upstream'),
    '/vault-popup': (response) =>
      response
        .writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'exposed' })
        .end('hello from upstream'),
    '/vault-frame': (response) =>
      response
        .writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'exposed' })
        .end('hello from upstream'),
    '/jar': (response) =>
      response
        .writeHead(200, {
          'content-type': 'text/plain',
          'set-cookie': 'jar=secret; SameSite=None; Secure',
        })
        .end('stored'),
    '/bytes': (response) => {
      const bytes = Buffer.alloc(3 * 1024 * 1024);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
    },
    '/empty': (response) => response.writeHead(204).end(),
    '/stream': (response) => stream(response, progress),
  };
  const handler = async (request, response) => {
    const { pathname, search } = new URL(request.url, 'https://upstream.test');
    const body = await collect(request);
    seen.push({
      method: request.method,
      path: pathname,
      search,
      headers: request.headers,
      body: body.toString('base64'),
    });
    if (request.method === 'OPTIONS') {
      return response.writeHead(pathname.startsWith('/strict/') ? 405 : 204).end();
    }
    if (pathname === '/hop') {
      const params = new URLSearchParams(search);
      const to = params.getAll('to');
      const delay = Number(params.get('delay') ?? 0);
      const headers = {
        'content-type': 'text/plain',
        'set-cookie': 'hop=secret; Secure; SameSite=None',
        'x-hop': 'seen',
        ...(params.has('cache') ? { 'cache-control': params.get('cache') } : {}),
        ...(to.length === 0 ? {} : { location: to.length === 1 ? to[0] : to }),
      };
      const answer = () =>
        response.writeHead(Number(params.get('status') ?? 302), headers).end('hop body');
      return delay ? setTimeout(answer, delay) : answer();
    }
    const route = routes[pathname];
    if (route) return route(response);
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        method: request.method,
        path: pathname,
        headers: request.headers,
        body: body.toString('base64'),
      })
    );
  };
  const server = await listen(tls, handler);
  const plain = await listen(undefined, handler);
  return {
    ...server,
    plainPort: plain.port,
    close: () => Promise.all([server.close(), plain.close()]),
    seen,
    progress,
  };
}

export async function ims(tls) {
  const authorized = [];
  const server = await listen(tls, (request, response) => {
    const url = new URL(request.url, 'https://ims-na1.adobelogin.com');
    const query = Object.fromEntries(url.searchParams);
    authorized.push(query);
    const answer = {
      good: { access_token: 'dummy-ims-token', state: query.state },
      stranger: { access_token: 'dummy-ims-token', state: 'another-request' },
      denied: { error: 'access_denied', state: query.state },
      sibling: { access_token: 'dummy-ims-token', state: query.state },
    }[query.client_id];
    const to = query.client_id === 'sibling' ? `${query.redirect_uri}evil` : query.redirect_uri;
    response.writeHead(302, { location: `${to}#${new URLSearchParams(answer)}` }).end();
  });
  return { ...server, authorized };
}
