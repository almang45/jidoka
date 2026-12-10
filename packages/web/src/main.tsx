import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { captureTokenFromUrl } from "./auth";

// Before first render, so the token leaves the address bar before anything can read or log it.
captureTokenFromUrl();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
