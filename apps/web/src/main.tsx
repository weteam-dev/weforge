import { Activity, Layers3 } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Account, restoreWorkspace, useSession } from "./account";
import { ServiceStatus } from "./status";
import { Dashboard, WorkspacePage } from "./workspace";
import "./style.css";

function App() {
  const { session, setSession } = useSession();
  const [dirty, setDirty] = useState(false);
  const workspace = /^\/workspaces\/([\da-f-]+)\/?$/i.exec(location.pathname);
  const dashboard =
    location.pathname === "/" || location.pathname === "/workspaces";
  const status = location.pathname === "/status";

  useEffect(() => {
    if (session.kind === "signedIn") restoreWorkspace();
  }, [session.kind]);

  useEffect(() => {
    // A page restored after a logout in this tab must check its session again.
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  return (
    <>
      <header className="topbar">
        <div className="topbar-content">
          <a href="/" className="brand" aria-label="WeForge 首页">
            <span className="brand-icon">
              <Layers3 size={21} aria-hidden="true" />
            </span>
            WeForge
          </a>
          <nav aria-label="主导航" className="navigation">
            <a
              href="/"
              aria-current={dashboard || workspace ? "page" : undefined}
            >
              工作区
            </a>
            <a href="/status" aria-current={status ? "page" : undefined}>
              <Activity size={15} aria-hidden="true" />
              服务状态
            </a>
          </nav>
          <Account
            session={session}
            dirty={dirty}
            onLogout={() => {
              setDirty(false);
              setSession({ kind: "signedOut" });
            }}
          />
        </div>
      </header>
      {status ? (
        <ServiceStatus />
      ) : !workspace && !dashboard ? (
        <main className="shell">
          <h1>页面不存在</h1>
          <p>
            <a href="/">返回工作区</a>
          </p>
        </main>
      ) : session.kind === "signedIn" ? (
        workspace ? (
          <WorkspacePage
            workspaceId={workspace[1]}
            login={session.login}
            onDirtyChange={setDirty}
          />
        ) : (
          <Dashboard />
        )
      ) : session.kind === "loading" ? (
        <main className="shell">
          <p role="status">正在打开工作区…</p>
        </main>
      ) : (
        <main className="shell">
          <div className="welcome">
            <h1>{workspace ? "打开共享工作区" : "我的工作区"}</h1>
            <p>
              {session.kind === "unavailable"
                ? "GitHub 登录服务暂不可用。请检查开发服务的登录配置，然后刷新页面。"
                : "使用组织成员的 GitHub 账号登录后，即可访问你的工作区。"}
            </p>
          </div>
          <ServiceStatus embedded />
        </main>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
