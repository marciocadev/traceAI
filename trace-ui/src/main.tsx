import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";
import { initTheme } from "./lib/theme";

// Light, dark or the OS's; Tailwind's `dark` variant keys off the class this sets on <html>.
initTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
