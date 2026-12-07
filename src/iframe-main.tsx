/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the status page. */
import { createRoot } from "react-dom/client";
import { StatusPage } from "./console.tsx";
import { createHost } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();
const el = document.getElementById("root");

if (el) {
  const root = createRoot(el);
  // Render once the Console has sent its context (until then there is no origin to talk to).
  void host.whenReady().then(() => {
    root.render(<StatusPage host={host} params={{}} />);
  });
}
