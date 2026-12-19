import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "../styles/tokens.css";
import "../styles/base.css";
import "../styles/shell.css";
import "../styles/ui.css";
import "../styles/welcome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PublicWelcomeView } from "../views/PublicWelcomeView";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PublicWelcomeView />
  </StrictMode>
);
