// Web bootstrap. Feature screens belong to their packages; this shell only proves the same-origin
// path browser -> web -> /v1 API -> database on a real stack, at phone and desktop widths.
import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

type Health = { state: "checking" } | { state: "ok"; database: string } | { state: "unavailable" };

function App() {
  const [health, setHealth] = useState<Health>({ state: "checking" });
  useEffect(() => {
    let live = true;
    fetch("/v1/health", { headers: { accept: "application/json" } })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(String(response.status));
        }
        const body = (await response.json()) as { database?: string };
        if (live) {
          setHealth({ state: "ok", database: body.database ?? "unknown" });
        }
      })
      .catch(() => {
        if (live) {
          setHealth({ state: "unavailable" });
        }
      });
    return () => {
      live = false;
    };
  }, []);
  const status =
    health.state === "checking"
      ? "Checking the Seats service…"
      : health.state === "ok"
        ? `Seats service ready (database ${health.database})`
        : "The Seats service is unavailable. Try again shortly.";
  return createElement(
    "main",
    { style: { maxWidth: "40rem", margin: "0 auto", padding: "1rem", fontFamily: "system-ui, sans-serif" } },
    createElement("h1", null, "Seats"),
    createElement("p", null, "Ride coordination for your ward."),
    createElement("p", { role: "status", "aria-live": "polite", "data-health": health.state }, status),
  );
}

const root = document.querySelector("#root");
if (!root) {
  throw new Error("missing #root");
}
createRoot(root).render(createElement(App));
