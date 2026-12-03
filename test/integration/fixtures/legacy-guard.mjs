export { protectedOrigins } from 'guard-baseline/protected.mjs';

const FORBIDDEN_HOST = /[\u0000-\u0020%\u007f#/:<>?@[\\\]^|]/;

function parsed(text) {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

export function strictGuard(base, rules) {
  const noncanonical = (text) => {
    if (typeof text !== 'string') return false;
    let u = parsed(text);
    for (let i = 0; u && rules.innerSchemes.includes(u.protocol.slice(0, -1)) && i < 8; i += 1) {
      u = parsed(u.href.slice(u.protocol.length));
    }
    if (!u?.hostname || u.hostname.startsWith('[')) return false;
    return FORBIDDEN_HOST.test(u.hostname);
  };
  const failClosed = rules.unparseable === 'protected';
  return {
    ...base,
    url: (text, options = {}) =>
      base.url(text, options) || (failClosed && !options.readOnly && noncanonical(text)),
    target: (info) => base.target(info) || (failClosed && noncanonical(info?.url)),
    unparseable: (text) => base.unparseable(text) || noncanonical(text),
  };
}
