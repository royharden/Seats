import { createElement } from "react";
import { createRoot } from "react-dom/client";

const root = document.querySelector("#root");
if (!root) {
  throw new Error("missing #root");
}
createRoot(root).render(createElement("p", null, "Seats"));
