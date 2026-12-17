import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { setLanguage } from "./api.ts";
import { clientLog } from "./clientLog.ts";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import "./styles.css";

// Read the launch token before anything else runs, then remove it from the address bar so it
// cannot be copied, bookmarked or leaked through history. It is exchanged once, in App.
const params = new URLSearchParams(window.location.search);
const launchToken = params.get("token");
const language = params.get("language") === "ar" ? "ar" : "en";
window.history.replaceState(null, "", `${window.location.pathname}?language=${language}`);

clientLog("info", "page.loaded", undefined, {
  has_token: !!launchToken,
  language,
  in_iframe: window.self !== window.top,
  ancestor_origin: window.location.ancestorOrigins?.[0],
  viewport: `${window.innerWidth}x${window.innerHeight}`,
});

setLanguage(language);
document.documentElement.lang = language;
document.documentElement.dir = language === "ar" ? "rtl" : "ltr";

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App launchToken={launchToken} language={language} />
  </ErrorBoundary>,
);
