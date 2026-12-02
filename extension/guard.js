import { bundledMatcher } from './init-guard.js';
import { engine } from './protected.mjs';

const core = engine();
const failure = core.refusal('engine.failure');
const decisions = Object.fromEntries(
  Object.entries(core).map(([name, decide]) => [
    name,
    (...args) => {
      try {
        return decide(...args);
      } catch (cause) {
        throw new Error(failure, { cause });
      }
    },
  ])
);
export const guard = { ...decisions, storageKey: (key) => decisions.storageKey(key).protected };

export function initScriptPrefix(rules) {
  return `if ((() => { ${bundledMatcher} return sliccGuard.protectedOrigins(${JSON.stringify(rules)}).frameClass({url:location.href,securityOrigin:self.origin}).protected; })()) throw new Error(${JSON.stringify(decisions.refusal('surface.protected'))});\n`;
}

export function frameProtected(frame, contextOrigin) {
  return (
    decisions.frameClass({
      url: frame.url ?? '',
      type: frame.type,
      securityOrigin: frame.securityOrigin,
      unreachableURL: frame.unreachableUrl,
      contextOrigin,
    }).protected || heldFailure(frame)
  );
}

export function nativeRootProtected(rows) {
  return (
    Array.isArray(rows) &&
    rows.some(
      (row) =>
        row?.frameId === 0 &&
        (!row.documentLifecycle || row.documentLifecycle === 'active') &&
        row.errorOccurred &&
        frameProtected({ url: 'chrome-error://chromewebdata/', unreachableUrl: row.url })
    )
  );
}

function signInMarked(text) {
  let current = text;
  for (let round = 0; ; round += 1) {
    const lower = current.toLowerCase();
    if (['redirect_uri=', 'client_id=', '/auth/callback'].some((marker) => lower.includes(marker)))
      return true;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (next === current) return false;
    if (round === 8) return true;
    current = next;
  }
}

export function heldFailure(frame) {
  const text = frame.unreachableUrl;
  if (typeof text !== 'string') return false;
  return signInMarked(text) || (URL.canParse(text) && signInMarked(new URL(text).href));
}
