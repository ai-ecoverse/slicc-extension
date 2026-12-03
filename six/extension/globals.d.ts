declare const __SLICC_EXT_DEV__: boolean;

declare module '*extension/guard.js' {
  export function withholdSetupEvent(
    method: string,
    params: Frame,
    failedUrl: string,
    frameId: string,
    loaderId: string | undefined,
    requests: { get(key: string): boolean | undefined; set(key: string, value: boolean): unknown }
  ): boolean;
  type Frame = Record<string, unknown>;
  export const guard: {
    url(text: string, options?: { readOnly?: boolean }): boolean;
    targetClass(facts: { url: string; type?: string }): { protected: boolean };
    inheriting(url: string): boolean;
    extensionFrame(url: string): boolean;
    foreignWorld(origin: string): boolean;
    unparseable(url: string): boolean;
    cookieDomain(domain: string): boolean;
    storageKey(key: string): boolean;
    refusal(key: string): string;
  };
  export function sealedFailedUrl(frame: Frame): string;
  export function sealedEventParams(method: string, params: Frame): Frame | undefined;
  export function sealedContentEvent(method: string): boolean;
  export function sealedInfo(info: Frame, failedUrl?: string): Frame;
  export function sealedMetadata(
    method: string,
    result: Frame,
    failedUrl: string,
    failedRead: boolean
  ): Frame;
  export function errorDocuments(
    api: typeof chrome
  ): (tabId: number, tab: ChromeTab) => Promise<boolean>;
  export function orderedSetupEvent<T>(
    check: { delivery?: Promise<void> },
    work: () => Promise<T>
  ): Promise<T>;
  export function verifiedErrorRoot(tab: { url?: string }, frame?: Frame): boolean;
  export function needsSetupHistory(tab: ChromeTab, pageUrl: string, locked: boolean): boolean;
  export function releaseSetupEvent(
    pending: Promise<boolean>,
    current: () => boolean
  ): Promise<boolean>;
  export function holdSetupEvent(method: string): boolean;
  export function setupDialog(method: string): boolean;
  export function matchingFailure(tab: { url?: string }, failed: unknown): boolean;
  export function errorView(tab: ChromeTab): ChromeTab;
  export function errorContentMethod(method: string, failedUrl?: string, params?: Frame): boolean;
  export function originContentMethod(method: string, params?: Frame): boolean;
  export function sealedSetup(method: string): boolean;
  export function lockSetup(method: string): boolean;
  export function confirmRecovery(
    check: () => Promise<boolean>,
    current: () => boolean
  ): Promise<void>;
  export function setupLocked(tab: ChromeTab, history: Frame): boolean;
  export function sealedPayload(
    method: string,
    params: Frame,
    frameId: string,
    sealed: boolean,
    requests: { get(key: string): boolean | undefined; set(key: string, value: boolean): unknown },
    setupLock?: boolean
  ): boolean;
  export function nativeRootProtected(rows: unknown): boolean;
  export function initScriptPrefix(rules: unknown): string;
  export function frameAccessProtected(frame: Frame): boolean;
  export function frameContentProtected(frame: Frame): boolean;
  export function frameProtected(frame: Frame, contextOrigin?: string): boolean;
  export function heldFailure(frame: Frame): boolean;
}
