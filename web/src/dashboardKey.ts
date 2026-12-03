/**
 * The dashboard's admin secret, in the browser. `bin/dashboard-open.sh` opens the page as `/#key=<secret>`;
 * a fragment never goes to the server, so it is read here (on load and on every `hashchange`, since pasting a link into an open tab does not reload), kept in this browser's local storage and
 * removed from the address bar. Every API call then sends it as a bearer.
 */
const STORAGE_KEY = "jarvis-dashboard-key";

/** Kept in memory too, so a page with blocked storage works until it is reloaded. */
let sessionKey: string | undefined;

/** What a 401 says: how to get the secret into this browser, from the host itself or from another machine. */
export const NOT_SIGNED_IN =
  "Not signed in: run bin/dashboard-open.sh on the machine that runs the bot, or run `bin/dashboard-open.sh --print --host <tailnet origin>` there (for example http://<tailnet-host>:<port>) and paste the link into this tab (no reload needed).";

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

/** Drop the key a request was SENT with after it got a 401, but never a newer key captured since (a stale in-flight 401 must not wipe it). */
export const forgetKeyIfSent = (sent: string | undefined, store: Store | undefined = storage()): void => {
  if (sent && currentKey(store) === sent) forgetKey(store);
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
export const currentKey = (store?: Store): string | undefined => sessionKey ?? storedKey(store);

type Place = { hash: string; pathname: string; search: string };
type Hist = { replaceState: (state: null, unused: string, url: string) => void };

/** Capture a `#key=` fragment from the address and take it out of the bar; true when it kept one. */
export const adoptHashKey = (place: Place, hist: Hist, store?: Store): boolean => {
  if (!captureKey(place.hash, store)) return false;
  hist.replaceState(null, "", place.pathname + place.search);
  return true;
};

/** The `hashchange` handler: a link pasted into an open tab changes only the hash, so keep the key and run the loaders again. */
export const adoptAndRevalidate = (place: Place, hist: Hist, router: { revalidate: () => Promise<void> }, store?: Store): boolean => {
  if (!adoptHashKey(place, hist, store)) return false;
  void router.revalidate();
  return true;
};
