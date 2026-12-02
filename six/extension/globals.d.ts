declare const __SLICC_EXT_DEV__: boolean;

declare module '*extension/guard.js' {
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
  export function nativeRootProtected(rows: unknown): boolean;
  export function initScriptPrefix(rules: unknown): string;
  export function frameProtected(frame: Frame, contextOrigin?: string): boolean;
  export function heldFailure(frame: Frame): boolean;
}
