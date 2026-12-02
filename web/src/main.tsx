// first: the key in the address must be stored before the router (imported below) fires its first request
import "./bootKey.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { router } from "./routes/router.tsx";
import { adoptHashKey } from "./dashboardKey.ts";
import "./styles.css";

// Pasting a link into a tab that is already open changes only the hash: no reload, so no load-time capture.
// Keep the key and re-run the loaders (a route that failed with 401 is loaded again).
window.addEventListener("hashchange", () => {
  if (adoptHashKey(window.location, history)) void router.revalidate();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
