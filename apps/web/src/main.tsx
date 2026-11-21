import { mountSeats } from "./app/application.ts";
import "./app/style.css";

const root = document.querySelector<HTMLElement>("#root");
if (!root) throw new Error("missing #root");
mountSeats(root);
