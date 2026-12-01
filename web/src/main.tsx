import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { router } from "./routes/router.tsx";
import { captureKey } from "./dashboardKey.ts";
import "./styles.css";

// `bin/dashboard-open.sh` opens `/#key=<secret>`: keep the secret, then take it out of the address bar.
if (captureKey(window.location.hash)) history.replaceState(null, "", window.location.pathname + window.location.search);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
