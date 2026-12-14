# slicc-extension

The Chrome extension for SLICC 7 (seven), the SLICC pages on `*.sliccy.ai`. Seven runs in an ordinary web tab, and a web page can't do some things seven needs: read other sites without CORS, drive the browser it runs in, sign in to Adobe in a popup it controls, or show a site that refuses to be framed. The extension gives seven pages those powers. No other site can use them, and they can't be turned on the vault or SLICC's own tabs.

It also keeps one SLICC tab open on `https://www.sliccy.ai/7/` and shows seven in Chrome's side panel. It always uses seven and never opens SLICC 6 (six).

## Install

Install **slicc** from the [Chrome Web Store](https://chromewebstore.google.com/detail/slicc/akjjllgokmbgpbdbmafpiefnhidlmbgf) (item `akjjllgokmbgpbdbmafpiefnhidlmbgf`). It needs Chrome 116 or later. Click the toolbar button: the side panel opens seven, and the extension opens a pinned SLICC tab in the background if none is open. [slicc-bios](https://github.com/ai-ecoverse/slicc-bios#network) picks the extension up on its own; its browser automation needs extension 7.10.0 or later.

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

A short example:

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

Most programs don't call these directly: [slicc-bios](https://github.com/ai-ecoverse/slicc-bios#browser-automation) drives the browser through `sliccExtension.cdp` and its [page frames](https://github.com/ai-ecoverse/slicc-bios#page-frames) use the framebuster, which [`<slicc-framebuster>`](https://github.com/ai-ecoverse/slicc-webcomponents#slicc-framebuster) wraps.

## What it guarantees

- **Only seven gets the extension.** The vault hosts, `get`, `mcpcat`, `echo`, `lease-pilot` and the sliccy.ai apex get no content scripts, relay or CDP, and neither does any site outside sliccy.ai. No web page can `chrome.runtime.connect` to the extension.
- **Protected origins are out of reach.** The protected origins are the vault hosts and the one-label sliccy.ai hosts (seven, www, branch previews such as `main--seven`), except `get`, `mcpcat`, `echo` and `lease-pilot`, which the guard drives as ordinary pages, like the apex. The CDP guard refuses to attach to, navigate to, read or intercept protected origins, and hides the `sliccy.ai` cookies they read. The rules come from the pinned [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#protected-origins) catalog and engine, and are certified with its [guard vectors](https://github.com/ai-ecoverse/slicc-browsers#guard-vectors).
- **No browser-wide weakening.** No `Browser.*` session, no certificate-error overrides.
- **Secrets stay in the service worker.** The relay omits credentials. A framebuster frame's own site gets the user's cookies for it, but the cookie values never reach the SLICC page, a port or a log.
- **Six's data is kept.** Nothing deletes what six stored (IndexedDB `records`, `chrome.storage.local`).
- **Releases roll forward.** A release never goes below the store's version, and adds no permission over the live listing except those in [`scripts/warning-free-permissions.json`](scripts/warning-free-permissions.json), which add no install warning. The store's copy is checked hourly against the GitHub release.

The [reference](#reference) below states each rule exactly. Everything the extension asks for is in [Permissions](#permissions).

## Where to go next

- [slicc-bios](https://github.com/ai-ecoverse/slicc-bios): seven itself, which uses the extension for its [network](https://github.com/ai-ecoverse/slicc-bios#network), [browser automation](https://github.com/ai-ecoverse/slicc-bios#browser-automation) and [side panel](https://github.com/ai-ecoverse/slicc-bios#tabs).
- [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp): the CDP client and `playwright-cli`, tested against this extension.
- [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers): the guard engine, the protected-origin catalog and the guard vectors.
- [slicc-webcomponents](https://github.com/ai-ecoverse/slicc-webcomponents#slicc-framebuster): `<slicc-framebuster>`, the component on top of framebuster frames.
- [mcpcat](https://github.com/ai-ecoverse/mcpcat): the annotations polyfill injected into framebuster frames.
- [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web#pipeline): the CI pipeline and test harness.
- [Development](#development) and [CI and releases](#ci-and-releases) to build, test and ship this repo.

---

## Reference

The contract for the extension's behaviour. The code and the tests in `test/integration/` are the source of truth for the details.

### Seven — CORS lifting and relay

1. **Rules.** A static `declarativeNetRequest` rule ([`extension/rules.json`](extension/rules.json)) adds `Access-Control-Allow-Origin: *`, `-Methods: *`, `-Headers: *, authorization` and `-Expose-Headers: *` to every `fetch`/XHR response, preflights included, of requests that a page on `sliccy.ai` or a subdomain starts. Hosts in `excludedInitiatorDomains`, the `initiatorLabels` the catalog excludes, aren't lifted. Rule 3 upgrades http requests for sliccy.ai and its subdomains to https before sending, with no http fallback. It covers `main_frame`, `sub_frame` and `object`, for iframe, frame, object and embed owners; fenced frames aren't measured, and WebView guests and other extensions' documents are out of scope. It holds for in-scope documents requested after the rule is active; already-loaded http documents, and about:blank documents inherited from them, stay until replaced. Rule 2 subtracts the header rewrite for http frame trees as defence in depth, not a closure. The complete closure is HTTPS-only service plus HSTS for sliccy.ai and its subdomains, once the browser knows the policy or has it preloaded; the extension doesn't depend on it. HTTPS documents keep their scheme and port; https popups on excluded labels are unchanged.
2. **The relay.** `globalThis.sliccExtension.fetch` sends the request from the service worker, which CORS doesn't apply to. That covers preflights the upstream answers with a non-2xx status, and request headers a page can't send. It always omits credentials, and headers a page can't send go only to the request's own origin, never across a cross-origin redirect.
3. **Redirects.** `sliccExtension.fetch(url, { redirect })` takes the three `fetch` modes. `follow`, the default, follows redirects and sets `response.url` and `response.redirected`. `error` rejects on any redirect. `manual` takes exactly one hop and resolves with the real 3xx status, its headers and an empty body, read from `chrome.webRequest` because the worker's own `fetch` only gets an opaque response; if that head can't be observed or is ambiguous, it rejects with a `TypeError`. Other responses pass through as usual. Any other mode rejects with a `TypeError` before anything is sent.

### Seven — Chrome debugger

`sliccExtension.cdp` is a CDP command surface on the `slicc-fetch` port, accepted only when `trusted()` passes. Its guard is the pinned, synchronous [`@ai-ecoverse/slicc-browsers`](https://github.com/ai-ecoverse/slicc-browsers#engine) WebAssembly engine embedded in `protected.mjs`, which supplies URL parsing, the Seven API role, frame and target classification, foreign execution worlds and protected-cookie ownership. Nothing is downloaded at runtime.

**Protected origins.** Opening, attaching and navigating refuse them, and init scripts don't run on them. Under `sliccy.ai`, a host exactly one label deep is protected unless the catalog's `protectedOrigins.zones` lists its label as unprotected (`get`, `mcpcat`, `echo`, `lease-pilot`): that covers seven, www, branch previews such as `main--seven` and the vault hosts, and `vault.sliccy.ai` is also protected by name. The apex and names two or more labels deep are ordinary, but cookies on `sliccy.ai` and `.sliccy.ai` stay protected, because protected hosts read them.

**Fetch interception.** `Fetch.enable` refuses a pattern whose host part, after URL parsing, is a protected host or has wildcards that could match one (`*.sliccy.ai/*`, `*seven.sliccy.ai*`), and, as unanalysable, one over 4096 characters or too complex to check. A wildcard-only host part (`*`, `*/data*`) is registered; each request it pauses is judged by its own URL, and a paused request to a protected origin is never delivered. `Network.setRequestInterception` and `Network.continueInterceptedRequest` are refused on every session; use `Fetch`.

**Browser-wide commands.** There is no browser session: the extension answers `Browser.getVersion` itself and refuses every other `Browser.*` command and `Target.createBrowserContext`. `Security.setIgnoreCertificateErrors` and `Security.setOverrideCertificateErrors` weaken TLS for the whole browser and are refused, so Playwright's `ignoreHTTPSErrors` and Puppeteer's `acceptInsecureCerts` aren't available; other connections are unaffected. `Emulation.getScreenInfos` works on page sessions, so Puppeteer's `browser.screens()` works through `ExtensionTransport`, and is refused without one. `Emulation.addScreen`, `removeScreen`, `setPrimaryScreen` and `updateScreen` stay refused.

**Cookies.** For the CDP cookie methods, cookies whose domain is `sliccy.ai` or `.sliccy.ai` are protected: `Network.getCookies`, `Network.getAllCookies` and `Storage.getCookies` drop them, `Network.setCookie`, `Network.setCookies`, `Storage.setCookies` and `Network.deleteCookies` refuse to write or delete them, and Network events lose them from `associatedCookies`, `blockedCookies`, `exemptedCookies` and `cookies`. Ordinary sign-in cookies pass. Raw Cookie and Set-Cookie lines keep their previous redirect handling pending engine phase 2. This is defence in depth: by design, and with no in-page cookie guard, pages on the zone's ordinary hosts (the apex, `get`, `mcpcat`, `echo`, `lease-pilot` and names two or more labels deep) can read and write these cookies through `document.cookie` and `cookieStore`, because the browser scopes them to every host under `sliccy.ai`. So SLICC's own hosts keep no secret in a parent-domain cookie; the only one they set is the non-secret `slicc-home=www`, from script.

**Locks on a page session.** A protective lock holds content, not stock-client setup: Runtime and Page subscriptions share the guard's backend subscriptions, and Network, Log, DOM, CSS and viewport setup reach Chrome without granting content access. Page-scoped `Target.setAutoAttach` acknowledges setup but neither changes private child interception nor yields child sessions. A history lock withholds content until fresh tab and current-history evidence agree on ordinary access. Returning to a live protected page still cuts the session.

**Network conditions.** On a page session, `Network.emulateNetworkConditions`, `Network.emulateNetworkConditionsByRule` and `Network.overrideNetworkState` are refused while the page's in-process frame tree holds a protected frame, such as the apex framing the vault or an unprotected label framing seven; cross-process frames don't count. A call that only turns them off (`offline: false`, `latency: 0`, both throughputs `-1`, rules made only of those, or none) is always admitted. When a protected frame commits in the page's process, even mid-call, or the tab commits or restores a page holding one, the guard silently resets the conditions any session of the tab set. `Network.setCacheDisabled` is admitted.

**Memory.** All tabs on one CDP connection share a 64 MiB retained-byte limit for script metadata, cached script events and held pause data. A debugger owner that would exceed it drops its records and resumes privately; commit and drop release its bytes, and the next ordinary document can start again.

**`sliccExtension.frames(tabId)`** returns a URL-free placement snapshot of an attached tab, on its own channel, never to `cdp.on` listeners. URLs, origins and native document IDs never leave the worker; root identity uses the verified frame and loader IDs.
- **Shape (version 2):** `revision`, `rootFrameId`, `rootLoaderId`, `frames` (numeric `frameId` and `parentFrameId`, and a worker-computed `kind`: `ordinary`, `protected` or `error`), `localFrames` and `remoteOwners` (`frameId`, `backendNodeId`). Unless every frame is ordinary, each frame carries only its kind, `rootFrameId` is omitted and `localFrames` and `remoteOwners` are empty, so no parent ID can name a protected frame; revision and root loader stay. Counts are list lengths and place frames only on an all-ordinary reply.
- **Error frames** also carry a boolean `errorProtected`: the engine's decision for the error document plus the separate sign-in hold. A failed destination isn't the error document's origin. A protected or unparseable failed URL still seals content reads and captures, with recovery and redacted frame metadata available. A failed URL carrying `redirect_uri=`, `client_id=` or `/auth/callback` at any decoding depth, or that doesn't decode, keeps the sign-in hold; otherwise it counts as ordinary for the identifier rule.
- **Refusals:** a protected cross-process iframe refuses with `slicc: refused: unsettled frame list`, from the worker's child-target closure check before serialization. So do protected evidence that can't be attributed to one of several native frames (no guessing from list order) and missing, stale or incomplete placement evidence. The worker checks the current generation and full native frame closure before replying, and classifies origins with its protected matcher.
- **DOM side effect:** `frames()` reads each cross-process iframe's owner with `DOM.getFrameOwner` on the tab's shared debugger session, so a client that bound the DOM tree may get the owner node's path through `DOM.setChildNodes`; such an event naming a protected URL isn't delivered.

**The frames lease.** `sliccExtension.cdp.framesLease` is `1`. `sliccExtension.cdp.send(method, params, sessionId, { framesRevision, rootLoaderId })` takes the `revision` and `rootLoaderId` of a settled `frames()` reply for the same tab, issued while the session was attached.
- It applies to `Page.captureScreenshot`, `Page.printToPDF`, `Page.captureSnapshot`, `Page.startScreencast`, `HeadlessExperimental.beginFrame` with a `screenshot` option and `LayerTree.makeSnapshot`, `replaySnapshot` and `profileSnapshot`. Other methods ignore it, refused commands stay refused, and without it nothing changes.
- If either value is no longer current, the command is refused with `slicc: refused: frames revision moved`, with `framesLeaseStage: 'not-dispatched'` before sending or `'result-withheld'` after, up to the reply's delivery; a withheld snapshot or stream is released and stays refused. A session attached after the reply, or that disabled a subscription since, is refused.
- The revision moves on every change to the tab's frame tree, cross-process iframes attaching and detaching and changes seen only in the native frame list included, but not on load events alone. It is never reused across attachments, connections or service worker restarts.
- A leased screencast stops when its revision moves: undelivered frames are dropped, the session gets one `slicc.framesLeaseLost` event with its `sessionId`, and its next `Page.screencastFrameAck` or `Page.stopScreencast`, and any acknowledgement of that cast's frames, answers with the same error.

**Child frames.** A child frame is judged by its own document URL, reported security origin and failed URL. A new blank document can inherit its creator's protected origin, but a later ordinary document doesn't inherit its parent's block. An opaque origin isn't protected, so a protected page's opaque `srcdoc` and `data:` frames and `data:` workers are ordinary, readable through the debugger. The extension probes an inheriting document for its own origin and rechecks its loader: no read attempted, or a read of an empty origin, is ordinary; a failed or timed-out probe with no other usable evidence refuses content commands, but not navigation, close or listing, until a read succeeds. Missing or stale placement or command-ownership evidence can still refuse a command. A protected frame with visible children can stay in the frame tree as an origin-only placeholder, without name, resources or identifiers. Whole-page operations in a mixed frame tree aren't guaranteed: the DOM and runtime guards restrict whole-realm reads, but screenshots and PDFs get no pixel filter.

**Sealed roots.** On an attached sealed root, parameterless `Page.getFrameTree` and `Page.getResourceTree` can return origin-only root metadata. Seven checks root, loader and session independently before and after the read and publishes only the engine-projected reply, without the root's resources; changed or unverified placement refuses the read.

### The SLICC tab and the side panel

`extension/panel.js` (service worker) and `extension/sidepanel.js` (panel page).
- **The leader:** a `www.sliccy.ai` tab whose committed URL is on `/7`, `/7/…` or `/os/…`, chosen in this order: the stored tab (`slicc_leader_tab_id` in `storage.session`), a pinned loaded one, a pinned one, a loaded one, the first. It's adopted as it is, URL and pinning unchanged; an unloaded one is reloaded. A `pendingUrl` counts only for the `/7/` tab the extension itself opened (`slicc_leader_created_tab_id` in `storage.session`), before its first commit, so a second panel open doesn't open a second tab; a committed six URL with `/7/` pending never counts. A six tab (`/?slicc=leader…`) or `/preview/` never counts.
- **No leader:** the extension opens `https://www.sliccy.ai/7/`, pinned and in the background. A new browser gets seven directly. A browser with a six profile on www gets the BIOS, which moves the profile into seven in place by framing six's `/upgrade-to-seven.html` ([slicc-bios](https://github.com/ai-ecoverse/slicc-bios#moving-slicc-6-into-seven)). The extension never opens six, and leaves a six tab it finds as it is.
- **The leader tab** is exempt from discarding (`autoDiscardable: false`). A top-frame commit that leaves seven, or closing it, drops it and tells the panel. On `chrome.runtime.onUpdateAvailable` the extension reloads the leader (at most once a minute), then itself. It reads the leader's URL first: a leader that left seven without a commit (`history.replaceState` to `/?slicc=leader`) is dropped, not reloaded, so an update never opens six.
- **The panel** connects on the `slicc-panel` port, which only this extension's side panel may open (`internal()` and no `sender.tab`), so `sidepanel.html` opened in a tab gets nothing. Each connect makes sure there is a leader and gets `{ kind: 'seven', url: 'https://www.sliccy.ai/os/' }`, which the panel frames. Seven lets only this extension's id frame `/os/`, runs there as a follower of the tab that owns the kernel, and never takes the kernel itself. The panel accepts `{ type: 'slicc-seven-panel', role }` only from that frame's window and origin, and shows it once `role` is `follower`.
- **Fallback:** a seven that doesn't answer within 20 s leaves the panel on *SLICC runs in its tab* with **Show SLICC tab**, which brings the leader tab and its window to the front. Every new seven commit in the leader (the BIOS's move landing on `/os/`, a reload) makes a panel that isn't live frame `/os/` again. Above a live frame, **Show SLICC tab** stays as a toolbar, hidden while the leader is the active tab in the panel's window. A dropped leader shows *Disconnected from SLICC.* with **Retry**.
- **The toolbar button** opens the side panel (`openPanelOnActionClick`).
- **Tests:** `seven-panel.test.mjs` (the real side panel against a fake www) and `panel-leader.test.mjs` (the update reload, the uncommitted `/7/` tab, the port gate and overlapping repaints, with fakes).

### Six is gone

There is no `externally_connectable`, so no web page, www included, can `chrome.runtime.connect` to the extension: six's CDP bridge, `fetch-proxy.fetch`, `secrets.crud`, `mount.sign-and-forward`, the cherry side panel, the secrets options page, handoff notifications and discovery are gone (`external-ports.test.mjs`). Nothing deletes what six stored: the `slicc-secrets` IndexedDB database and `chrome.storage.local` stay in place, unread (`upgrade.test.mjs` updates 6.249.3 and 7.15.18 in place and compares every record).

### Adobe sign-in

`sliccExtension.signIn({ clientId, scopes, imsEnvironment })` signs in to Adobe IMS with `chrome.identity.launchWebAuthFlow`.

Seven's own sign-in popup opens on `about:blank#slicc-sign-in-<nonce>`, with a nonce of 1 to 64 base64url characters. `sliccExtension.cdp` lists that page with this exact URL on every target path (`Target.getTargets`, `Target.getTargetInfo`, `Target.targetCreated`, `Target.targetInfoChanged` and `Target.attachedToTarget`), so seven can find the popup and keep it away from automation. Every other inherited document is listed as plain `about:blank`; once the popup navigates away, it's listed by its new document.

### Framebuster frames

`sliccExtension.framebuster.open(url, { scope })` lets a seven page show a page that refuses framing in one iframe, for [`<slicc-framebuster>`](https://github.com/ai-ecoverse/slicc-webcomponents#slicc-framebuster). It resolves with a frozen `{ src, closed, close, annotations }`: set `src` as the iframe's `src`. `close()` removes the rules and resolves `closed`, which also resolves when the calling page unloads or the service worker connection drops. `sliccExtension.framebuster.version` is `2`.

- **Marker.** `src` is `url` plus the fragment directive `:~:slicc-framebuster=<uuid>` (after `&` if it has one). Chrome strips it before the framed page runs, so the page sees its own URL and fragment, never its token. Cross-origin redirects keep it, because the fragment carries over.
- **The rule.** Each `open` adds DNR session rules for that token: `sub_frame` only, `initiatorDomains` the caller's host, `excludedRequestDomains` `sliccy.ai`, and `tabIds` the caller's tab (`scope: 'tab'`, the default) or `-1` (`scope: 'panel'`, for the side panel's `/os/`, which has no `sliccExtension`). They remove `X-Frame-Options`, remove `Content-Security-Policy` only when a CSP header contains `frame-ancestors` (any case, any header), and set `Cross-Origin-Resource-Policy: cross-origin` and `Cross-Origin-Embedder-Policy: credentialless` over the page's own. A plain iframe, a guessed token, or the token in another tab, on a non-SLICC page, after `close()`, or in a frame the framed page or another non-SLICC document starts, stays refused with its own headers. A second iframe with the same `src` in the same tab is lifted too; only the SLICC page holding the marked `src` can create one.
- **Cross-origin isolation.** Seven's service worker ([slicc-bios](https://github.com/ai-ecoverse/slicc-bios#what-the-service-worker-serves) `src/sw.js`), not the server, serves seven's documents with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: same-origin`. Under that COEP, a cross-origin document loads in a plain iframe only with CORP `cross-origin` and its own COEP `require-corp` or `credentialless`; otherwise only a cookieless `credentialless`-attribute iframe loads. The two headers let a plain, credentialed iframe load. On its own, Chrome sends a cross-site frame only `SameSite=None; Secure` cookies, and only when it allows third-party cookies; the sign-in cookies below add the rest.
- **What breaks inside.** `credentialless` breaks less than `require-corp`, which also blocks cross-origin images and scripts without CORP. Cross-origin images and scripts, CORS fonts, same-origin requests with cookies, credentialed CORS `fetch` and `credentialless` iframes still load. Cross-origin no-CORS requests lose their cookies (an image that needs a session shows signed out), a plain cross-origin iframe whose page sends no CORP and COEP is refused, and a dedicated worker whose script sends no COEP fails to start. DNR can't condition on the parent, so these limits apply under an unisolated seven page too.
- **CSP trade-off.** DNR sets, appends or removes whole headers, and appending can't loosen `frame-ancestors`, since every policy is enforced. So a CSP with `frame-ancestors` is dropped whole in the framebuster frame, script, connect and frame sources included; a CSP without it is kept. Before Chrome 128, which added response header conditions, the rule removes any CSP on the frame.
- **Refused.** `open` rejects a URL that isn't absolute `http:` or `https:`, any host on `sliccy.ai` (a trailing dot included), and an unknown scope.
- **Sign-in cookies.** While a framebuster frame is open, its page gets the user's cookies for its own origin as a top-level tab would: `SameSite=Lax`, `Strict`, default and `None`, `HttpOnly`, and parent-`Domain` cookies, each only on the paths its `Path` allows.
  - **Source:** the service worker reads them with `chrome.cookies` for the origin of the URL passed to `open`, from the calling tab's cookie store (an Incognito tab's own, when the extension is allowed there). If that store can't be determined, nothing is sent or stored.
  - **Rules:** DNR session rules set the `Cookie` header, for at most 32 cookie paths. One covers the frame's navigation, the marked `sub_frame` request from the caller's host, so each new `src` seven sets gets all cookies. For `scope: 'tab'` a second covers requests in the caller's tab that a document of that origin starts: fetch, XHR, images, scripts, dedicated workers and its navigations within the origin. They're rebuilt when a cookie of that host changes and removed by `close()`.
  - **Cross-site:** other origins, a same-site API included, get only what Chrome sends a cross-site frame (`SameSite=None`), so a cross-site POST gets `SameSite=None` cookies only, without Chrome's two-minute allowance for new default cookies. A redirect to another host gets that host's own cookies as a cross-site frame would, never the first host's. No rule matches a `sliccy.ai` host.
  - **Secrecy:** values stay in the service worker and its session rules; they aren't logged and never reach the page, the port or an error message.
- **Set-Cookie.** `Set-Cookie` on responses of the frame's own origin, from that frame only (by `webRequest` frame id), is stored with `chrome.cookies` as that site's own cookie in the same store, so Lax, Strict and default cookies are kept as in a top-level tab, and the site's `Max-Age=0` or past `Expires` removes its cookie. `Partitioned` cookies are left to Chrome. Storing is asynchronous, so a request right after the response can go out before the new cookie is in the rules.
- **Cookie limits.** DNR can't tell frames apart within a tab, so while a site's framebuster frame is open, other frames of that site in SLICC's tab also get the cookies on the requests they start, not on their own navigation. The header is set whatever the credentials mode, so `credentials: 'omit'` from that origin isn't honoured. A page that navigates itself to another site gets no Lax cookie there, only `SameSite=None`. `document.cookie` and `CookieStore` in the frame still see only what Chrome gives a cross-site frame. Shared and service workers aren't covered; WebSocket handshakes from the origin match the request rule, untested. `scope: 'panel'` gets the navigation rule only: the side panel's top-level document is the extension's, so Chrome already sends a frame's own requests with its site's cookies. Chrome's per-site cookie settings aren't consulted.
- **Not this rule's job.** Apart from the cookies, the framed page only becomes displayable: no sandbox flags, messaging or access. Isolation, the sandbox without top navigation and the annotation-only channel belong to the component. Navigations the framed page starts itself (links, a reload from inside) aren't lifted; to re-navigate, open a new `src`.
- **Annotations.** For a `scope: 'tab'` framebuster, the extension injects the [mcpcat](https://github.com/ai-ecoverse/mcpcat) annotations polyfill with `chrome.scripting`.
  - **Where:** only the frame whose first navigation carries its token (by `webNavigation` frame id), and only its http(s) documents that are ordinary for the guard (by document id), each new ordinary document again; a protected one gets nothing. Never SLICC's own document, other frames (a second one with the same `src` included) or other tabs.
  - **What:** the page API (`annotationApi`) in the main world, the editor (`annotationEditor`) in the extension's isolated world, with a fresh channel per document.
  - **Bundle:** both come from the pinned `@ai-ecoverse/mcpcat` package's `./annotations` export. `scripts/build-annotations.mjs` copies it to `extension/mcpcat-annotations.mjs`, writes the editor wrapper `extension/annotations.js`, and refuses an `annotationsVersion` other than 1. Nothing is fetched at runtime.
  - **Out:** the editor's `send` reaches the service worker through `chrome.runtime.sendMessage`, accepted only from the registered tab, frame, current document and channel, which keeps `annotation` (filtered by mcpcat's `acceptAnnotation`, at most 200 held), `discard`, `submit` and `mode` and drops the rest.
  - **API:** each `submit` reaches the caller once through `frame.annotations.on(listener)` as `{ kind: 'batch', documents: [{ url, origin }], annotations }`, each annotation with `status: 'sent'` and `origin`, the same `data` as mcpcat's `--annotations-exec`. A mode change is `{ kind: 'mode', active }`. `frame.annotations.mode(active)` toggles the editor and resolves `false` when nothing is injected (always for `scope: 'panel'`, which `chrome.scripting` can't reach).
  - **Not here:** the component relays batches as licks and applies the annotation schema again; the framed page's own `postMessage` never takes this path.
- **Tests:** `framebuster.test.mjs`, `framebuster-isolation.test.mjs` (under seven's real service worker, vendored from slicc-bios at the commit in `test/integration/fixtures/slicc-bios/pin.json`), `framebuster-fallback.test.mjs`, `framebuster-cookies.test.mjs` and `framebuster-cookies-api.test.mjs`.

### Handshake

At `document_start` on `https://*.sliccy.ai/*` the extension defines a frozen `globalThis.sliccExtension` in the page's own world.

The service worker requires the engine's `seven` role and a matching HTTPS origin; the full guard engine stays there. Both Seven document-start gates, and the synchronous check before client init scripts, embed only the released URL classifier: WebAssembly first, the matching JavaScript classifier when WebAssembly is unavailable or CSP refuses compilation. An engine error doesn't authorize the page or run the client script. `scripts/build-seven.mjs` also generates the Chrome manifest exclusions, and writes the labels in its `initiatorLabels` allowlist as `excludedInitiatorDomains` in `extension/rules.json`, so requests those hosts start aren't lifted. CI fails if the committed manifest or rules are out of date.

### PRE-1 origin protection

Which pages get which extension surfaces, following the manifest and the Seven role. Which hosts the CDP guard protects as targets is the catalog rule in [Seven — Chrome debugger](#seven--chrome-debugger).

| Page                                                          | Content scripts | Relay fetch |     CDP (content script)      |
| ------------------------------------------------------------- | :-------------: | :---------: | :---------------------------: |
| www.sliccy.ai                                                 |        ✓        |      ✓      | ✓ (protected targets blocked) |
| seven.sliccy.ai and other one-label hosts such as main--seven |        ✓        |      ✓      | ✓ (protected targets blocked) |
| vault.sliccy.ai, vault-preview.sliccy.ai, vault-\*.sliccy.ai  |        —        |      —      |               —               |
| get, mcpcat, echo and lease-pilot under sliccy.ai, the apex   |        —        |      —      |               —               |
| External sites                                                |        —        |      —      |               —               |

The content-script CDP refuses protected targets, so it can't drive or read seven's, www's or the vault's tabs. The relay fetch is separate: it sends the page's request from the service worker without credentials and doesn't consult the protected-origin rules.

### Development

```bash
npm run build
npm test
npm run pack
```

`npm run build` runs `scripts/build-seven.mjs`, which generates the gates, the engine loader and the protected rules from the pinned `@ai-ecoverse/slicc-browsers`, fetching nothing. Everything else in `extension/` is hand-written JavaScript. `npm test` runs the integration tests. Fakes of Chrome debugger reads answer the forms Chrome refuses with the error text measured in Chrome: `Target.getTargetInfo` with a `targetId` on a tab session answers `{"code":-32000,"message":"Not allowed"}`. `npm run pack [version]` writes `artifacts/slicc-extension.zip`. The manifest carries the production `key`, so the unpacked extension has Chrome Web Store ID `akjjllgokmbgpbdbmafpiefnhidlmbgf`.

After a build, `node scripts/guard-test-files.mjs` lists the integration files that import the guard directly, through a fixture or as an esbuild entry point, plus its three explicit Chromium placement controls, each marked real-harness or fake-API. It doesn't replace the full CI shards.

### Store artwork

With Node 26 and FFmpeg (libx264 and PNG), run `npm --prefix promo run produce` from the repo root. It installs the promo dependencies and Playwright’s Chrome for Testing, then writes the silent video and both tiles to `promo/out/`. To splice in a silent MP4, run `npm --prefix promo run render -- /path/to/clip.mp4 20 28` (start and end in seconds; requires ffprobe).

### CI and releases

`.github/workflows/ci.yml` is the only caller of [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline) (`pipeline.yml@v2.8.4`, matching the `@ai-ecoverse/slicc-shared-web` devDependency). Require `ci / integration` and `ci / review`.
- **Pull requests and the merge queue:** `slicc-lint` (Biome, `typecheck` and the shared rules), then `test/integration/*.test.mjs` split by timing over 4 shards, each running `npm test` (which builds first), then on a pull request the Claude and Codex reviews. Chrome runs headed on CI, each browser on its own Xvfb display, and headless locally; `SLICC_HEADLESS=1` or `0` overrides.
- **The guard sweep:** `guard-<transport>-<variant>.test.mjs` runs the pinned [slicc-browsers guard vectors](https://github.com/ai-ecoverse/slicc-browsers#guard-vectors) on `seven`, `prompt` and `lagging`, `GUARD_PARALLEL` rows at a time (4 by default). Each file fails unless every row passes or skips for a known reason, with no all-skip run and no failed, incomplete, forged or missing row, and prints its `GUARD-PASS` line. The rows go to `artifacts/guard/<transport>-<variant>.json`, which the reviewers get.
- **`main`:** semantic-release builds and packs `artifacts/slicc-extension.zip`, checks it with `scripts/check-live-permissions.mjs`, and attaches it to the GitHub release. When a new `v*` tag points at the commit, the `cws` job publishes that zip with `scripts/cws-publish.mjs`.
- **Store verify.** `.github/workflows/cws-verify.yml` runs hourly on main. It checks that the crx the Chrome Web Store serves, minus `_metadata/` and the `update_url` line the store inserts, is byte-identical to the release's `slicc-extension.zip` of that version, that this zip matches a rebuild from the release's tag, and that the tag is on main. It sets a `cws-verify` check run on the tag commit and fails on any difference.

### Store publishing

`CHROME_WEB_STORE_MODE` defaults to `publish`, which uploads and submits the release. Set the repository variable to `upload` to upload a draft without submitting it, then fill in the permission justifications in the store dashboard. Unset it and re-run the release's `cws` job to upload and publish; the API documentation doesn't confirm that replacing an unsubmitted draft with the same version is allowed, so if the store refuses the repeated upload, submit the draft in the dashboard. Other values are rejected.

Releases roll forward only. `scripts/cws-publish.mjs` refuses a version that isn't newer than the store's, and before uploading refuses a release ZIP whose `manifest.json` version isn't the release's (`cws-publish.test.mjs`). `scripts/pack.mjs` never ships the old generated `six-sw.js`, `secrets.js` or `seven.js` left in an older checkout (`pack-stale.test.mjs`). `scripts/check-live-permissions.mjs` refuses a release whose permissions or host permissions add anything over the live listing's manifest or, when the listing can't be read, over [`scripts/permissions-baseline.json`](scripts/permissions-baseline.json): 7.15.18's permissions without `notifications`. [`scripts/warning-free-permissions.json`](scripts/warning-free-permissions.json) lists permissions that may be added without moving the baseline: `scripting` and `cookies`, which add no install warning with `<all_urls>` host access already granted.

### Permissions

| Permission                            | Justification                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `debugger`                            | `sliccExtension.cdp` for seven pages                                               |
| `alarms`                              | Wakes the service worker to detach a stuck debugger session                        |
| `tabs`                                | The SLICC tab, and tab queries for CDP                                             |
| `identity`                            | Adobe IMS sign-in via `launchWebAuthFlow`                                          |
| `storage`                             | The leader tab id and debugger state in `storage.session`                          |
| `webRequest`                          | Relay redirect heads                                                               |
| `webNavigation`                       | The guard's frame evidence and the leader tab's commits                            |
| `declarativeNetRequestWithHostAccess` | Static CORS rules + session rules for forbidden headers and framebuster frames     |
| `sidePanel`                           | The side panel that frames seven's `/os/`                                          |
| `scripting`                           | Injects the annotations polyfill into the registered framebuster frame only        |
| `cookies`                             | Sends the user's own cookies to a framebuster frame's page and stores what it sets |
| `<all_urls>` (host)                   | Relay fetch to any URL, DNR rules for any upstream                                 |
