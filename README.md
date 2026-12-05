# slicc-extension

Chrome MV3 extension that serves both six (the hosted leader tab on `www.sliccy.ai`) and seven (SLICC pages on `*.sliccy.ai`). It lifts CORS, relays fetch requests, proxies the Chrome debugger, manages secrets, and provides the side panel UI.

## Seven — CORS lifting and relay

1. **Rules.** A static `declarativeNetRequest` rule ([`extension/rules.json`](extension/rules.json)) adds `Access-Control-Allow-Origin: *`, `-Methods: *`, `-Headers: *, authorization` and `-Expose-Headers: *` to every `fetch`/XHR response, preflights included, of requests that a page on `sliccy.ai` or a subdomain starts, except hosts matching `excludedInitiatorDomains`, the labels in the `initiatorLabels` allowlist that the catalog excludes. Rule 3 upgrades http requests for sliccy.ai and its subdomains to https before sending them, with no http fallback. Covered resource types: `main_frame`, `sub_frame`, `object`. Frame owners: iframe, frame, object and embed; fenced frames are not measured. WebView guests and documents loaded by other extensions are out of scope. This holds for in-scope documents requested after the rule is active in a browser with the extension. Already-loaded http documents and about:blank documents inherited from them stay until replaced. Rule 2 subtracts the header rewrite for http frame trees as defence in depth; it is not a closure. HTTPS-only service plus HSTS for sliccy.ai, including subdomains, is the complete closure once the policy is known to the browser or preloaded; the extension does not depend on it. HTTPS documents keep their scheme and port; https popups on excluded labels are unchanged.
2. **The relay.** `globalThis.sliccExtension.fetch` sends the request from the extension's service worker, which CORS doesn't apply to. That covers preflights the upstream answers with a non-2xx status and the request headers a page can't send. It always omits credentials, and the headers a page can't send go only to the request's own origin, not across a cross-origin redirect.
3. **Redirects.** `sliccExtension.fetch(url, { redirect })` takes the three `fetch` modes. `follow`, the default, follows redirects and sets `response.url` and `response.redirected`. `error` rejects on any redirect. `manual` takes exactly one hop and resolves with the real 3xx status, its headers and an empty body. The worker's own `fetch` only gets an opaque response there, so it reads the head from `chrome.webRequest`; if that head can't be observed or is ambiguous, `manual` rejects with a `TypeError`. Responses that aren't redirects pass through as usual. Any other mode rejects with a `TypeError` before anything is sent.

## Seven — Chrome debugger

`sliccExtension.cdp` is a CDP command surface on the `slicc-fetch` port. The service worker accepts the port only when `trusted()` passes. Both transports use the synchronous `@ai-ecoverse/slicc-browsers` WebAssembly engine embedded in `protected.mjs`. Opening, attaching and navigating refuse protected origins. URL parsing, the Seven API role, frame and target classification, foreign execution worlds and protected-cookie ownership come from the pinned engine; neither transport downloads code at runtime. Under `sliccy.ai`, a host exactly one label deep is protected unless the catalog's `protectedOrigins.zones` lists its label as unprotected (`get`, `mcpcat`, `echo`, `lease-pilot`). That covers seven, www, branch previews such as `main--seven` and the vault hosts; `vault.sliccy.ai` is also protected by name. The apex and names two or more labels deep are ordinary pages, but cookies on `sliccy.ai` and `.sliccy.ai` stay protected because the protected hosts read them. Seven's `Fetch.enable` refuses a pattern whose host part is a protected host after URL parsing, or whose host part has wildcards and could match a protected host, such as `*.sliccy.ai/*` or `*seven.sliccy.ai*`; a pattern longer than 4096 characters, or one too complex to check, is refused as unanalysable. Patterns whose host part is a wildcard alone, such as `*` or `*/data*`, are registered, and the requests they pause are still judged by their own URL: a paused request to a protected origin is never delivered. Six registers every pattern and applies the same paused-request judgement. Init scripts refuse to run on protected hosts.

Cookies whose domain is `sliccy.ai` or `.sliccy.ai` count as protected for the CDP cookie methods: `Network.getCookies`, `Network.getAllCookies` and `Storage.getCookies` drop them from their results, and `Network.setCookie`, `Network.setCookies`, `Storage.setCookies` and `Network.deleteCookies` refuse to write or delete them. Both transports also filter `associatedCookies`, `blockedCookies`, `exemptedCookies` and `cookies` on Network events. Ordinary sign-in cookies pass. Raw Cookie and Set-Cookie lines retain their previous redirect handling pending engine phase 2. This filter is defence in depth. Pages on the ordinary hosts under the zone (the apex, `get`, `mcpcat`, `echo`, `lease-pilot` and names two or more labels deep) can still read and write such cookies themselves through `document.cookie` and `cookieStore`, because the browser scopes those cookies to every host under `sliccy.ai`; this is by design, and the extension adds no in-page cookie guard. As a standing rule, SLICC's own hosts keep no secret in a parent-domain cookie; the only parent-domain cookie they set is the non-secret `slicc-home=www`, set from script.

On an attached page session, a protective lock holds content, not stock-client setup. Runtime and Page subscriptions share the guard’s existing backend subscriptions; Network, Log, DOM, CSS and viewport setup can reach Chrome without granting content access. Page-scoped `Target.setAutoAttach` acknowledges setup but does not let clients change private child interception or obtain child sessions. A history lock withholds content until fresh tab and current-history evidence agree on ordinary access. Returning to a live protected page still cuts the session.

All tabs on one CDP connection share a 64 MiB retained-byte limit for script metadata, cached script events and held pause data. A debugger owner that would exceed it drops its records and resumes privately; commit and drop release its bytes, and the next ordinary document can start again.

Successful `sliccExtension.frames(tabId)` calls return a URL-free placement snapshot for an attached tab. A protected cross-process iframe refuses with `slicc: refused: unsettled frame list` instead of returning a snapshot; the worker's child-target closure check rejects it before serialization. Version 2 contains `revision`, `rootFrameId`, `rootLoaderId`, `frames` with numeric `frameId`, `parentFrameId` and a worker-computed `kind` (`ordinary`, `protected` or `error`), `localFrames` and `remoteOwners` with `frameId` and `backendNodeId`. Identifiers and owner records are included only when every frame is ordinary. Otherwise each frame carries only its kind, `rootFrameId` is omitted, and `localFrames` and `remoteOwners` are empty; revision and root loader generation stay. This also prevents a descendant parent ID from naming a protected frame. Each `error` frame also carries a worker-computed boolean `errorProtected`, which reports the engine’s decision for the error document and the separate sign-in hold. A failed destination is not the origin of the browser error document. A protected or unparseable failed URL still seals content reads and captures. Recovery operations and redacted frame metadata remain available; sign-in-marked failures retain their hold. With no such evidence it counts as ordinary for the identifier rule. If protected evidence cannot be attributed to one of several candidate native frames, placement refuses instead of guessing from list order. Counts are the lengths of the lists and are used for placement only on an all-ordinary reply. The worker checks the current generation and complete native frame closure before replying and classifies origins with its existing protected matcher. URLs, origins and native document IDs never leave the worker on this API; root identity uses the verified frame and loader IDs. Replies use their dedicated channel and never reach `cdp.on` listeners. Missing, stale or incomplete placement evidence still refuses. `frames()` reads the owner of each cross-process iframe with `DOM.getFrameOwner` on the tab's shared debugger session, so a client that has bound the DOM tree may receive the owner node's path through `DOM.setChildNodes`; such an event whose nodes name a protected URL is not delivered.

A child frame is judged by its own document URL, reported security origin and failed URL. A new blank document can inherit its creator's protected origin, but a later ordinary document does not inherit a block from its parent. An opaque origin is not a protected origin. The extension probes an inheriting document for its own origin and rechecks its loader. No read attempted or a successful read of an empty origin is ordinary. A failed or timed-out origin probe with no other usable evidence refuses content commands until a successful read; it does not hold navigation, close or listing. Missing or stale placement or command-ownership evidence can still refuse a command. For a protected frame with visible children, the frame tree can retain an origin-only placeholder; its name, resources and identifiers are not included. These rules do not guarantee whole-page operations in a mixed frame tree. Six can refuse attachment to an already-mixed tree. The DOM and runtime guards restrict whole-realm reads; this does not add a pixel filter to screenshots or PDF output.

## Six — hosted leader tab

The extension manages a pinned leader tab at `https://www.sliccy.ai/?slicc=leader`. The leader tab connects via `externally_connectable` and gets:
- **CDP bridge** (`slicc.cdp-bridge` port): full `chrome.debugger` pass-through with three-factor pin (origin allowlist + tab id + top frame).
- **Fetch proxy** (`fetch-proxy.fetch` port): secret-injected fetch with S3 SigV4 and DA sign-and-forward, forbidden header restoration via session DNR rules.
- **Secrets CRUD** (`secrets.crud` port): chrome.storage-backed secret management.
- **Sign-and-forward** (`mount.sign-and-forward`): S3/DA mount signing.

## Six — side panel

The side panel (`sidepanel.html`) mounts a cherry follower iframe that connects to the leader tab's tray. The controller manages boot, ready, and disconnected states with automatic reconnection.

## Seven on www — leader tab and side panel

After the in-place upgrade (slicc-bios#648), seven's service worker answers `www.sliccy.ai/?slicc=leader` with a redirect to `/os/`, so the leader tab ends up on seven.
- **The upgrade, as the extension sees it:** the extension's own leader URL (`?slicc=leader&ext=<id>`) starts a top-frame navigation, and the navigation commits on `/os/` with `server_redirect` in `webNavigation`'s transition qualifiers. Seven's service worker and a network 302 both count. The extension then sets `slicc_seven_upgraded` in `chrome.storage.local`, which only the extension's own pages and worker can read and write (`TRUSTED_CONTEXTS`). The upgrade is one-way per browser. A script navigation (`location.assign('/os/')`), a redirect from another URL (`/7` to `/7/`) and a `pushState` are no upgrade.
- **The six leader document:** exactly `https://www.sliccy.ai/?slicc=leader` (the origin, the path `/`, and `slicc=leader`), one predicate for the leader tab, the commits and the pins. `/preview/x.html?slicc=leader` or `/doc?slicc=leader` is not the leader.
- **The leader:** a six leader tab always wins. Before the upgrade, the extension never adopts a seven tab and creates a six leader instead. After it, a `www.sliccy.ai` tab whose committed URL is on `/os/` or `/7/` is the leader: the stored tab first, then a pinned one, then a loaded one. It's adopted as it is, without changing its URL or pinning it, and other seven tabs stay open. Before this change, every panel open created another leader tab. A `pendingUrl` never counts.
- **Leaving the leader document:** every top-frame commit in the stored tab is checked. A six leader URL keeps it as six. Seven keeps it as seven only after the upgrade. Anything else, `/preview/` included, drops the stored leader and tells the panel.
- **The former leader:** the upgrade moves six's own leader tab to `/os/` by script (six's step-aside), which is no proof, so that move drops it as the leader. The extension remembers it (`slicc_former_leader_tab_id` in `storage.session`).
  - **First panel open after the upgrade:** the extension opens a new leader, and seven redirects it, which is the proof. If the former leader is still on seven, the extension keeps it as the seven leader and closes the tab it just opened, so the upgrade leaves one pinned leader, not two.
  - **A former leader that has left seven:** it isn't adopted.
  - **The tab it closes:** only one it opened itself.
- **Six's ports never reach seven:** the CDP bridge, `fetch-proxy.fetch`, `secrets.crud` and `mount.sign-and-forward` refuse:
  - a sender on `/os/`, `/7` or `/7/` (`leader-is-seven`);
  - any sender while the stored leader is seven (`leader-is-seven`);
  - a sender whose document didn't commit on the six leader URL (`not-leader-document`), as a first claim or as the stored tab.

  The last check uses the sender's `documentId` against the commit the extension saw for that tab, so a page that `pushState`s a leader URL is refused. A commit made before the worker listened (a browser start, an update) is checked with `webNavigation.getFrame`.
- **The panel:** when the leader is seven, the service worker sends the panel `{ kind: 'seven', url: 'https://www.sliccy.ai/os/' }`, both when the panel connects and when the leader's upgrade redirect commits. The panel frames that URL in place of cherry. Seven lets only this extension's id frame `/os/`, runs there as a follower tab of the one that owns the kernel, and never takes the kernel itself (ai-ecoverse/slicc-bios#1530). The panel accepts `{ type: 'slicc-seven-panel', role }` only from that frame's window and origin, and shows it once `role` is `follower`. Above the live seven frame, **Show SLICC tab** brings the existing leader tab and its Chrome window to the front without opening Settings. While the leader is the active tab in the panel's window, the panel hides **Show SLICC tab**, in every state.
- **Fallback:** a seven that doesn't answer within 20 s (an older seven, which refuses the frame) leaves the panel on *SLICC runs in its tab* with **Show SLICC tab**, which brings the leader tab to the front.
- **Tests:** `seven-panel.test.mjs`, against a fake www that redirects the leader, once by a service worker and once by a 302 when `__Host-slicc-six-retired` is set. It covers:
  - `/preview/x.html?slicc=leader` refused as a first claim, and after the stored leader navigates there;
  - before the upgrade, the forgeries above, and a seven tab never adopted;
  - after the upgrade, every pinned port refusing the seven leader, on `/os/`, on `/7/` and after it moves to `/preview/`;
  - the panel ignoring a message of another type, from another origin, or from its own window.
  - the upgrade's script move of the leader to `/os/`, where the next panel open keeps that pinned tab and closes the one it opened, a former leader that left seven, which is not adopted, a leader tab the user opened, which is never closed, and no former leader, where nothing is closed.

## Six — secrets

The secrets options page (`secrets.html`) manages named secrets with per-domain scoping, S3 profiles, and OAuth extra domains. Secrets are encrypted with AES-GCM and kept as records in IndexedDB; older plaintext and `{ct, iv}` entries in `chrome.storage.local` migrate on first access.

## Adobe sign-in

`sliccExtension.signIn({ clientId, scopes, imsEnvironment })` signs in to Adobe IMS with `chrome.identity.launchWebAuthFlow`.

## Handshake

At `document_start` on `https://*.sliccy.ai/*` the extension defines a frozen `globalThis.sliccExtension` in the page's own world.

The service worker requires the engine’s `seven` role and a matching HTTPS origin. The full guard engine stays in the service worker. Both Seven document-start gates and the synchronous check before client init scripts embed only the released URL classifier. It uses WebAssembly first and the matching JavaScript classifier when WebAssembly is unavailable or CSP refuses compilation. An engine error does not authorize the page or run the client script. `scripts/build-seven.mjs` also generates the Chrome manifest exclusions. For the labels in its `initiatorLabels` allowlist, it also writes them as the rule's `excludedInitiatorDomains` in `extension/rules.json`, so requests those hosts start are not lifted. In CI the build fails if the committed manifest or rules are out of date.

## PRE-1 origin protection

Which pages get which extension surfaces. This follows the manifest and the Seven role; which hosts the CDP guard protects as targets is the catalog rule above.

| Page                                                          | Content scripts | Relay fetch |     CDP (content script)      |     CDP (bridge)     | Side panel | Secrets |
| ------------------------------------------------------------- | :-------------: | :---------: | :---------------------------: | :------------------: | :--------: | :-----: |
| www.sliccy.ai                                                 |        ✓        |      ✓      | ✓ (protected targets blocked) | ✓ (three-factor pin) |     ✓      |    ✓    |
| seven.sliccy.ai and other one-label hosts such as main--seven |        ✓        |      ✓      | ✓ (protected targets blocked) |          —           |     —      |    —    |
| vault.sliccy.ai, vault-preview.sliccy.ai, vault-\*.sliccy.ai  |        —        |      —      |               —               |          —           |     —      |    —    |
| get, mcpcat, echo and lease-pilot under sliccy.ai, the apex   |        —        |      —      |               —               |          —           |     —      |    —    |
| External sites                                                |        —        |      —      |               —               |          —           |     —      |    —    |

Both six's bridge CDP and seven's content-script CDP refuse to target protected origins, so neither can drive or read seven's, www's or the vault's tabs. The relay fetch is separate: it sends the page's request from the service worker without credentials and does not consult the protected-origin rules. Both refuse the deprecated `Network.setRequestInterception` and `Network.continueInterceptedRequest` on every session; intercept requests through `Fetch` instead.

## Development

```bash
npm run build
npm test
npm run pack
```

`npm run build` bundles six's TypeScript source in `six/` into `extension/six-sw.js`, `sidepanel.js`, and `secrets.js` with esbuild. It fetches nothing, and a rebuild is byte-identical (`rebuild.test.mjs` checks it). `npm run typecheck` checks `six/`. `npm test` runs integration tests. A fake of a Chrome debugger read answers the forms Chrome refuses with the error text measured in Chrome: `Target.getTargetInfo` with a `targetId` on a tab session answers `{"code":-32000,"message":"Not allowed"}`. `npm run pack [version]` writes `artifacts/slicc-extension.zip`. The manifest carries the production `key`, so the unpacked extension has Chrome Web Store ID `akjjllgokmbgpbdbmafpiefnhidlmbgf`.

After a build, `node scripts/guard-test-files.mjs` lists the integration files that import the guard directly, through a fixture, or as an esbuild entry point, plus its three explicit Chromium placement controls. Each entry distinguishes real-harness files from fake-API files. This focused list does not replace the full CI shards.

## CI and releases

`.github/workflows/ci.yml` is the only caller of [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline) (`pipeline.yml@v2.8.4`, matching the `@ai-ecoverse/slicc-shared-web` devDependency). Require `ci / integration` and `ci / review`.
- **Pull requests and the merge queue:** `slicc-lint` (Biome, `typecheck` and the shared rules), then the files in `test/integration/*.test.mjs` split by timing over 4 shards, each running `npm test` (which builds first), then on a pull request the Claude and Codex reviews. Chrome runs headed on CI, each browser on its own Xvfb display, and headless locally; `SLICC_HEADLESS=1` or `0` overrides.
- **The guard sweep:** `guard-<transport>-<variant>.test.mjs` runs the pinned `@ai-ecoverse/slicc-browsers` guard vectors on `seven` and `six-bridge`, `prompt` and `lagging`, `GUARD_PARALLEL` rows at a time (4 by default). Each file fails unless every row passes or skips for a known reason, with no all-skip run and no failed, incomplete, forged or missing row, and prints its `GUARD-PASS` line. The rows go to `artifacts/guard/<transport>-<variant>.json`, which the reviewers get.
- **`main`:** semantic-release builds and packs `artifacts/slicc-extension.zip`, checks it with `scripts/check-live-permissions.mjs` and `scripts/check-six-floor.mjs`, and attaches it to the GitHub release. When a new `v*` tag points at the commit, the `cws` job checks the six floor again and publishes that zip with `scripts/cws-publish.mjs`, which refuses any version not newer than the store's.
- **Store verify.** `.github/workflows/cws-verify.yml` runs hourly on main. It checks that the crx the Chrome Web Store serves, minus `_metadata/` and the `update_url` line the store inserts, is byte-identical to the `slicc-extension.zip` of the release with that version. It also checks that this zip matches a rebuild from the release's tag, and that the tag is on main. It sets a `cws-verify` check run on the tag commit and fails on any difference.

## Six source

`six/extension/` is slicc's `packages/chrome-extension/src` and `six/shared-ts/` the `packages/shared-ts` modules it reaches, both imported from the slicc commit in [`six/upstream.json`](six/upstream.json) and edited here from then on. [`six/manifest.json`](six/manifest.json) is that release's manifest, the permission baseline when the live listing is unreachable; `six/upstream.json` pins its sha256. `@slicc/shared-ts` resolves through `paths` in `tsconfig.json`, which esbuild reads too; cherry is the exact-pinned npm package `@ai-ecoverse/cherry`, bundled at build time.

`CHROME_WEB_STORE_MODE` defaults to `publish`, which uploads and submits the release. Set the repository variable to `upload` to upload a draft without submitting it, then fill in the permission justifications in the store dashboard. Unset the variable and re-run the release’s `cws` job to upload and publish; the API documentation does not confirm that replacing an unsubmitted draft with the same version is allowed, so if the store refuses the repeated upload, submit the existing draft in the dashboard. Other mode values are rejected.

Releases roll forward only. Before publishing, `scripts/check-six-floor.mjs` refuses a release based on an older six than the live listing carries. Once the live build comes from `six/`, it refuses legacy `(six vX)` builds and any release that isn't newer than the live one, and `scripts/cws-publish.mjs` checks the version against the store again.

## Permissions

| Permission                            | Used by | Justification                                           |
| ------------------------------------- | ------- | ------------------------------------------------------- |
| `debugger`                            | Both    | CDP proxy for seven pages and six bridge                |
| `alarms`                              | Seven   | Wakes the service worker to detach a stuck debugger session |
| `tabs`                                | Six     | Leader tab management, tab queries for bridge CDP       |
| `tabGroups`                           | Six     | Tab group management for leader tab                     |
| `identity`                            | Both    | Adobe IMS sign-in via launchWebAuthFlow                 |
| `storage`                             | Six     | Secrets storage in chrome.storage.local                 |
| `webRequest`                          | Both    | Handoff Link headers, discovery, relay redirect heads   |
| `declarativeNetRequestWithHostAccess` | Both    | Static CORS rules + session rules for forbidden headers |
| `notifications`                       | Six     | Handoff notification toasts                             |
| `sidePanel`                           | Six     | Cherry follower side panel                              |
| `<all_urls>` (host)                   | Both    | Relay fetch to any URL, DNR rules for any upstream      |
