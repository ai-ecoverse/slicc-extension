# slicc-extension

![Sliccy, a felt ice-cream cone, waves from a drawer pulled out of the side of a browser window](https://raw.githubusercontent.com/ai-ecoverse/slicc-extension/main/docs/hero.webp)

The Chrome extension for SLICC 7 (seven), the SLICC pages on `*.sliccy.ai`. Seven runs in an ordinary web tab, and a web page can't do some things seven needs: read other sites without CORS, drive the browser it runs in, sign in to Adobe in a popup it controls, or show a site that refuses to be framed. The extension gives seven pages those powers. No other site can use them, and the debugger can't be turned on the vault or SLICC's own tabs.

It also keeps one SLICC tab open on `https://www.sliccy.ai/7/` and shows seven in Chrome's side panel. It always uses seven and never opens SLICC 6 (six).

## Install

Install **slicc** from the [Chrome Web Store](https://chromewebstore.google.com/detail/slicc/akjjllgokmbgpbdbmafpiefnhidlmbgf) (item `akjjllgokmbgpbdbmafpiefnhidlmbgf`). It needs Chrome 116 or later; framebuster frames keep a page's own CSP only from Chrome 128.

Click the toolbar button to open the side panel. [slicc-bios](https://github.com/ai-ecoverse/slicc-bios#network), seven itself, picks the extension up on its own: its network goes through the extension's fetch, and its [browser automation](https://github.com/ai-ecoverse/slicc-bios#browser-automation) through the extension's debugger, from extension 7.10.0 on.

## The SLICC tab and the side panel

The extension keeps one **leader tab**, the tab that runs seven's kernel:

- If a `www.sliccy.ai` tab already shows seven (on `/7/` or `/os/`), the extension adopts it as it is.
- Otherwise it opens `https://www.sliccy.ai/7/`, pinned and in the background. A browser that still has a six profile gets the BIOS there, which moves that profile into seven in place.
- Chrome doesn't discard the leader tab. When the extension updates, it reloads the leader, then itself.

The **side panel** shows seven's `/os/` as a follower of the leader tab; it never takes the kernel itself. If seven doesn't answer within 20 seconds, the panel says *SLICC runs in its tab* and offers **Show SLICC tab**, which brings the leader to the front. If the leader tab closes or leaves seven, the panel shows *Disconnected from SLICC.* with **Retry**.

## What a seven page gets

At `document_start` the extension defines a frozen `globalThis.sliccExtension` on seven's pages:

| Surface | What it does |
| --- | --- |
| CORS rules | Responses to requests a sliccy.ai page starts get permissive CORS headers |
| `sliccExtension.fetch(url, init)` | `fetch` from the service worker: no CORS, no credentials, headers a page can't send |
| `sliccExtension.cdp` | The Chrome DevTools Protocol over `chrome.debugger`, minus protected origins |
| `sliccExtension.frames(tabId)` | A URL-free snapshot of an attached tab's frames |
| `sliccExtension.signIn(options)` | Adobe IMS sign-in through `chrome.identity` |
| `sliccExtension.framebuster.open(url)` | Shows a page that refuses framing in one iframe, with annotations |

```js
if (globalThis.sliccExtension) {
  const res = await sliccExtension.fetch('https://example.com/api', { redirect: 'manual' });
  console.log(res.status, res.headers.get('location'));

  const off = sliccExtension.cdp.on((event) => console.log(event));
  const { targetInfos } = await sliccExtension.cdp.send('Target.getTargets', {});

  const frame = await sliccExtension.framebuster.open('https://example.com/', { scope: 'tab' });
  iframe.src = frame.src;
  frame.annotations.on((batch) => console.log(batch));
  await frame.close();
  off();
}
```

Most programs don't call these directly: seven's [browser automation](https://github.com/ai-ecoverse/slicc-bios#browser-automation) drives `sliccExtension.cdp`, and [`<slicc-framebuster>`](https://github.com/ai-ecoverse/slicc-webcomponents#slicc-framebuster) wraps the framebuster.

### Fetch

`sliccExtension.fetch` takes the usual `fetch` arguments. It always omits credentials, and sends headers a page can't set only to the request's own origin, never across a cross-origin redirect.

| `redirect` | Result |
| --- | --- |
| `follow` (default) | Follows redirects; sets `response.url` and `response.redirected` |
| `error` | Rejects on any redirect |
| `manual` | One hop: the real 3xx status and headers, with an empty body |

### Chrome debugger

`sliccExtension.cdp.send(method, params, sessionId)` sends a CDP command and resolves with its result; `sliccExtension.cdp.on(listener)` receives events and returns a function that removes the listener. Puppeteer's `ExtensionTransport` and other CDP clients run on top of it, with these differences from a full DevTools connection:

- There is no browser session. `Browser.getVersion` works; other `Browser.*` commands and `Target.createBrowserContext` are refused.
- Certificate-error overrides are refused, so Playwright's `ignoreHTTPSErrors` and Puppeteer's `acceptInsecureCerts` aren't available.
- Use `Fetch` to intercept requests; the deprecated `Network.setRequestInterception` is refused.
- The debugger can't open, attach to, navigate to, read or intercept protected origins, and doesn't return the `sliccy.ai` cookies they read. A style sheet that an ordinary page loads from a protected origin, directly or by redirect, is the one exception: the debugger shows it and reads its text like any other sheet on that page, with only the origin of its URL and no source map URL. A linked style sheet whose URL a redirect chose is also listed by origin only.

For screenshots, PDFs and screencasts that must match a known frame layout, call `sliccExtension.frames(tabId)` and pass its `revision` and `rootLoaderId` as a fourth argument, `{ framesRevision, rootLoaderId }`. If the tab's frames change in between, the command is refused with `slicc: refused: frames revision moved` instead of capturing a different page.

To tell whether an event arrived live under such a layout, call `await sliccExtension.cdp.enableArrivals()` once; then `sliccExtension.cdp.arrival(event)`, `fence(tabId, inventory, since)` with the unchanged object `frames()` returned, `onMoved(listener)`, `live(record)` and `onRetired(listener)` report it without changing the events themselves (`sliccExtension.cdp.arrivals` is `1` when available).

### Adobe sign-in

`sliccExtension.signIn({ clientId, scopes, imsEnvironment })` signs in to Adobe IMS with `chrome.identity.launchWebAuthFlow` and resolves with the token. Seven's own sign-in popup opens on `about:blank#slicc-sign-in-<nonce>`, and the debugger lists it under that exact URL, so seven can find it and keep automation away from it.

### Framebuster frames

`sliccExtension.framebuster.open(url, { scope })` lets seven show a page that refuses framing (`X-Frame-Options`, CSP `frame-ancestors`) in one iframe. It resolves with `{ src, closed, close, annotations }`: set `src` as the iframe's `src`, and call `close()` when done. The frame also closes when the calling page unloads.

| Option | Meaning |
| --- | --- |
| `scope: 'tab'` (default) | The frame is in the calling tab; annotations work |
| `scope: 'panel'` | The frame is in the side panel's `/os/`; no annotations |

- **Only that frame.** `src` carries a secret token that Chrome strips before the page runs. A plain iframe, another tab or a non-SLICC page with the same URL stays refused. `open` refuses non-http(s) URLs and every `sliccy.ai` host except the ones the guard treats as ordinary: the apex, `get`, `mcpcat`, `echo` and `lease-pilot`. A redirect or navigation from one of those onto any other `sliccy.ai` host stays refused.
- **Signed in.** The framed page gets the user's cookies for its own site, as a top-level tab of that site would, and cookies it sets are kept. A framed `sliccy.ai` page gets only what Chrome itself sends: the extension adds no cookie to it and stores none it sets.
- **Differences from a normal tab.** The page runs credentialless, so some cross-origin loads that need a session show signed out, and a dedicated worker or nested iframe without the right headers doesn't load. A page whose CSP contains `frame-ancestors` loses its whole CSP inside the frame. While the frame is open, other frames of that site inside SLICC's tab also get its sign-in cookies, and `credentials: 'omit'` from that site isn't honoured there. Links the framed page follows itself aren't lifted; open a new `src` instead.
- **Annotations.** For `scope: 'tab'`, the extension injects [mcpcat](https://github.com/ai-ecoverse/mcpcat)'s annotations editor into the frame, except on `sliccy.ai` pages. `frame.annotations.mode(true)` turns it on; each batch the user sends reaches `frame.annotations.on(listener)` as `{ kind: 'batch', documents, annotations }`, and mode changes as `{ kind: 'mode', active }`.

## What you can rely on

- **Only seven gets the extension.** The vault hosts, `get`, `mcpcat`, `echo`, `lease-pilot`, `ntfy`, the sliccy.ai apex and every site outside sliccy.ai get no content scripts, fetch relay or debugger. No web page can `chrome.runtime.connect` to the extension.
- **Protected origins are out of reach.** The vault hosts and the one-label sliccy.ai hosts (seven, www, branch previews such as `main--seven`), except `get`, `mcpcat`, `echo` and `lease-pilot`, can't be driven or read through the debugger. Hosts are checked under Unicode 18 IDNA. A URL whose host is invalid under it is refused, such as a right-to-left label holding U+1B3A. A one-label sliccy.ai host stays protected even when its label is invalid: written as `xn--` it is still a seven host, written in Unicode it is not. The list comes from the pinned [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#protected-origins) catalog, and every build is tested with its [guard vectors](https://github.com/ai-ecoverse/slicc-browsers#guard-vectors).
- **No browser-wide weakening.** No browser session and no certificate-error overrides.
- **Nothing is fetched at runtime.** The guard engine and the annotations editor are bundled at pinned versions.
- **Secrets stay in the service worker.** The fetch relay omits credentials. A framebuster frame's own site gets the user's cookies for it, but the cookie values never reach the SLICC page, a port or a log.
- **Six's data is kept.** Nothing deletes what six stored (IndexedDB `records`, `chrome.storage.local`), though the extension no longer reads it.
- **Releases roll forward.** A release never goes below the store's version, and adds no permission over the live listing except those in [`scripts/warning-free-permissions.json`](scripts/warning-free-permissions.json), which add no install warning. The store's copy is checked hourly against the GitHub release.

## Permissions

| Permission                            | Justification                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `debugger`                            | `sliccExtension.cdp` for seven pages                                               |
| `alarms`                              | Wakes the service worker to detach a stuck debugger session                        |
| `tabs`                                | The SLICC tab, and tab queries for CDP                                             |
| `identity`                            | Adobe IMS sign-in via `launchWebAuthFlow`                                          |
| `storage`                             | The leader tab id and debugger state in `storage.session`                          |
| `webRequest`                          | Relay redirect heads, and where style sheets were served from for the guard        |
| `webNavigation`                       | The guard's frame evidence and the leader tab's commits                            |
| `declarativeNetRequestWithHostAccess` | Static CORS rules + session rules for forbidden headers and framebuster frames     |
| `sidePanel`                           | The side panel that frames seven's `/os/`                                          |
| `scripting`                           | Injects the annotations polyfill into the registered framebuster frame only        |
| `cookies`                             | Sends the user's own cookies to a framebuster frame's page and stores what it sets |
| `<all_urls>` (host)                   | Relay fetch to any URL, DNR rules for any upstream                                 |

## Where to go next

- [slicc-bios](https://github.com/ai-ecoverse/slicc-bios#network): seven itself, which uses the extension for its network and [browser automation](https://github.com/ai-ecoverse/slicc-bios#browser-automation).
- [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#protected-origins): the guard engine, the protected-origin catalog and the guard vectors.
- [slicc-webcomponents](https://github.com/ai-ecoverse/slicc-webcomponents#slicc-framebuster): `<slicc-framebuster>`, the component on top of framebuster frames.
- [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#install): the CDP client and `playwright-cli`, tested against this extension.
- [mcpcat](https://github.com/ai-ecoverse/mcpcat#install): the annotations editor injected into framebuster frames.
- [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web#pipeline): the CI pipeline and test harness.

## Development

```bash
npm run build
npm test
npm run pack
```

`npm run build` generates the gates, the engine loader and the protected rules from the pinned `@ai-ecoverse/slicc-browsers`, and the annotations bundle from the pinned `@ai-ecoverse/mcpcat`; it fetches nothing. Everything else in `extension/` is hand-written JavaScript. `npm test` builds and runs the integration tests in [`test/integration/`](test/integration), which drive the real extension in Chromium and specify its behaviour. `npm run pack [version]` writes `artifacts/slicc-extension.zip`. The manifest carries the production `key`, so the unpacked extension has the store's ID.

The store's video and promo tiles render with `npm --prefix promo run produce` (Node 26 and FFmpeg) into `promo/out/`.

## CI and releases

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline). Require `ci / integration` and `ci / review`.

- **Pull requests and the merge queue:** `slicc-lint`, then the integration tests over 4 shards, including the [slicc-browsers guard vectors](https://github.com/ai-ecoverse/slicc-browsers#guard-vectors), then on a pull request the Claude and Codex reviews.
- **`main`:** semantic-release packs `artifacts/slicc-extension.zip`, checks its permissions against the live listing (or [`scripts/permissions-baseline.json`](scripts/permissions-baseline.json) when the listing can't be read), and attaches it to the GitHub release. The `cws` job publishes each new `v*` tag to the Chrome Web Store, refusing any version that isn't newer than the store's.
- **Store verify:** [`.github/workflows/cws-verify.yml`](.github/workflows/cws-verify.yml) checks hourly that the store serves the release's zip byte for byte, and that the zip matches a rebuild of its tag on main.

## Store publishing

The repository variable `CHROME_WEB_STORE_MODE` sets what the `cws` job does:

| Value | Effect |
| --- | --- |
| unset or `publish` | Upload and submit the release |
| `upload` | Upload a draft without submitting it, for example to fill in new permission justifications in the store dashboard |

Other values are rejected. After an `upload`, unset the variable and re-run the release's `cws` job to publish; if the store refuses the repeated upload, submit the draft in the dashboard.
