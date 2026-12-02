/**
 * Imported FIRST by `main.tsx`: `bin/dashboard-open.sh` opens `/#key=<secret>`, and the secret must be stored before
 * `routes/router.tsx` is evaluated, because `createBrowserRouter` starts the root loader (`GET /api/bootstrap`) at once.
 * Capturing after it sent that request with no bearer, and its 401 wiped the key just stored.
 */
import { adoptHashKey } from "./dashboardKey.ts";

const browser = globalThis as unknown as { location: Parameters<typeof adoptHashKey>[0]; history: Parameters<typeof adoptHashKey>[1] };
adoptHashKey(browser.location, browser.history);
