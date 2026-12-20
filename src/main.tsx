import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/ui.css";
import "./styles/views.css";
import "./styles/welcome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";

function startApp() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

if (import.meta.env.MODE === "native") {
  void import("./lib/native-api").then(startApp);
} else {
  startApp();
}
