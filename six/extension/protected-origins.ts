import catalog from '@ai-ecoverse/slicc-browsers';
import { guard } from '../../extension/guard.js';

export const PROTECTED_REFUSAL = guard.refusal('surface.protected');
export const PROTECTED_RULES = {
  ...catalog.protectedOrigins,
  refusal: PROTECTED_REFUSAL,
  unparseableRefusal: guard.refusal('url.invalid'),
  extensionFrames: {
    ...catalog.protectedOrigins.extensionFrames,
    shownRefusal: guard.refusal('extension.shown'),
    presentRefusal: guard.refusal('extension.present'),
  },
};

export function isProtectedUrl(rawUrl: string | undefined, readOnly = false): boolean {
  return guard.url(rawUrl ?? '', { readOnly });
}

export function isUnparseableUrl(rawUrl: string): boolean {
  return guard.unparseable(rawUrl);
}

export function refuseUnparseableDestination(url: unknown): void {
  if (typeof url === 'string' && /^\s*[a-z][a-z0-9+.-]*:/i.test(url) && guard.unparseable(url)) {
    throw new Error(guard.refusal('url.invalid'));
  }
}

export function inheritsOrigin(url: string): boolean {
  return guard.inheriting(url);
}

export function isProtectedTarget(url: string, type?: string): boolean {
  return guard.targetClass({ url, type }).protected;
}

export function isProtectedTargetType(type: unknown): boolean {
  return typeof type === 'string' && isProtectedTarget('', type);
}

export function isProtectedCookieDomain(domain: string): boolean {
  return guard.cookieDomain(domain);
}

export function isProtectedStorageKey(key: string): boolean {
  return guard.storageKey(key);
}

export function isProtectedTab(tab: ChromeTab | undefined): boolean {
  return !!tab && (isProtectedTarget(tab.url ?? '') || isProtectedTarget(tab.pendingUrl ?? ''));
}
