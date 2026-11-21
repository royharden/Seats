// Test-only React bridge resolved in the web package; not a browser assertion.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DriverProgress } from "./progress.tsx";
import type { DriverProgressView, ProgressSelection } from "./progress-source.ts";
export const renderProgressFixture = (selected: ProgressSelection, view: DriverProgressView) => renderToStaticMarkup(createElement(DriverProgress,
  { state: { kind: "ready", command: "idle", legs: [{ selected, result: { kind: "ready", view } }] }, record() {}, retry() {}, reload() {} }));
