/**
 * The dashboard's admin secret, in the browser. `bin/dashboard-open.sh` opens the page as `/#key=<secret>`;
 * a fragment never goes to the server, so it is read here once, kept in this browser's local storage and
 * removed from the address bar. Every API call then sends it as a bearer.
 */
const STORAGE_KEY = "jarvis-dashboard-key";

/** Kept in memory too, so a page with blocked storage works until it is reloaded. */
let sessionKey: string | undefined;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The secret in a `#key=...` fragment, or undefined. */
export const keyFromHash = (hash: string): string | undefined => {
  if (!hash.startsWith("#")) return undefined;
  const value = new URLSearchParams(hash.slice(1)).get("key")?.trim();
  return value ? value : undefined;
};

const storage = (): Store | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

export const storedKey = (store: Store | undefined = storage()): string | undefined => {
  try {
    return store?.getItem(STORAGE_KEY)?.trim() || undefined;
  } catch {
    return undefined;
  }
};

export const forgetKey = (store: Store | undefined = storage()): void => {
  sessionKey = undefined;
  try {
    store?.removeItem(STORAGE_KEY);
  } catch {
    /* storage blocked: nothing was kept */
  }
};

/** Keep the secret a fragment carries and say whether the address bar should drop it. */
export const captureKey = (hash: string, store: Store | undefined = storage()): boolean => {
  const key = keyFromHash(hash);
  if (!key) return false;
  try {
    store?.setItem(STORAGE_KEY, key);
  } catch {
    /* storage blocked: this page load still works only until reload */
  }
  sessionKey = key;
  return true;
};

/** The secret to send, if this browser has one. */
export const currentKey = (): string | undefined => sessionKey ?? storedKey();
