import { ConfirmProvider } from "./components/ui/confirm";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react";
import App from "./App";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import "./operations.css";
import "./controls.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <IconContext.Provider value={{ size: 18, weight: "regular" }}>
      <ConfirmProvider>
        <App />
      </ConfirmProvider>
    </IconContext.Provider>
  </StrictMode>,
);
