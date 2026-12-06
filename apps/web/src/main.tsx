import { Activity, Database, RefreshCw, Server, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  apiReadinessSchema,
  healthPaths,
  type ApiReadiness,
} from "@weforge/protocol";
import { Account } from "./account";
import "./style.css";

type Status =
  | { kind: "loading" }
  | { kind: "offline" }
  | { kind: "checked"; value: ApiReadiness };

function App() {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const pending = status.kind === "loading";
  const checks = status.kind === "checked" ? status.value.checks : undefined;
  const summary =
    status.kind === "offline"
      ? "API unreachable"
      : status.kind === "loading"
        ? "Checking services"
        : status.value.status === "ready"
          ? "All services ready"
          : "Dependencies unavailable";

  useEffect(() => {
    const controller = new AbortController();
    async function checkServices() {
      try {
        const response = await fetch(healthPaths.apiReady, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(5_000),
          ]),
        });
        const result = apiReadinessSchema.parse(await response.json());
        if (response.status !== (result.status === "ready" ? 200 : 503)) {
          throw new Error("Unexpected readiness response");
        }
        if (!controller.signal.aborted)
          setStatus({ kind: "checked", value: result });
      } catch {
        if (!controller.signal.aborted) setStatus({ kind: "offline" });
      }
    }
    void checkServices();
    return () => controller.abort();
  }, [refresh]);

  const services = [
    {
      label: "API",
      icon: Server,
      up: pending ? undefined : status.kind === "checked",
    },
    { label: "PostgreSQL", icon: Database, up: checks?.database },
    { label: "Runner", icon: Terminal, up: checks?.runner },
  ];

  return (
    <>
      <header className="topbar">
        <div className="topbar-content">
          <div className="topbar-brand">
            <Activity aria-hidden="true" size={20} />
            <span>WeForge</span>
          </div>
          <Account />
        </div>
      </header>
      <main>
        <div className="heading">
          <h1>Service status</h1>
          <button
            type="button"
            disabled={pending}
            aria-label="Refresh status"
            title="Refresh status"
            onClick={() => {
              setStatus({ kind: "loading" });
              setRefresh((current) => current + 1);
            }}
          >
            <RefreshCw aria-hidden="true" size={18} />
          </button>
        </div>
        <p role="status">{summary}</p>
        <ul aria-label="Services">
          {services.map(({ label, icon: Icon, up }) => (
            <li key={label}>
              <span className="service">
                <Icon aria-hidden="true" size={18} />
                {label}
              </span>
              <span
                className="status"
                data-state={up === undefined ? "unknown" : up ? "up" : "down"}
              >
                {up === undefined ? "Unknown" : up ? "Ready" : "Unavailable"}
              </span>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
