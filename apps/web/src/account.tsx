import { Github, LogOut } from "lucide-react";
import { useEffect, useState } from "react";

const authPath = "/api/v1/auth";
const timeoutMs = 5_000;

export type Session =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "signedOut" }
  | { kind: "signedIn"; login: string };

function readSession(payload: unknown): Session {
  if (typeof payload !== "object" || payload === null || !("user" in payload)) {
    return { kind: "unavailable" };
  }
  const { user } = payload;
  if (user === null) return { kind: "signedOut" };
  if (
    typeof user === "object" &&
    "login" in user &&
    typeof user.login === "string" &&
    user.login.trim()
  ) {
    return { kind: "signedIn", login: user.login };
  }
  return { kind: "unavailable" };
}

export function useSession() {
  const [session, setSession] = useState<Session>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    async function loadSession() {
      try {
        const response = await fetch(`${authPath}/session`, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(timeoutMs),
          ]),
        });
        if (!response.ok) throw new Error("Session endpoint unavailable");
        const session = readSession(await response.json());
        if (!controller.signal.aborted) setSession(session);
      } catch {
        if (!controller.signal.aborted) setSession({ kind: "unavailable" });
      }
    }
    void loadSession();
    return () => controller.abort();
  }, []);

  return { session, setSession };
}

const returnPathKey = "weforge.loginReturn";
const workspacePath = /^\/workspaces\/[\da-f-]+\/?$/i;

export function rememberWorkspace() {
  try {
    sessionStorage.removeItem(returnPathKey);
    if (workspacePath.test(location.pathname))
      sessionStorage.setItem(
        returnPathKey,
        location.pathname + location.search,
      );
  } catch {
    /* Storage may be disabled for this browser. */
  }
}

export function restoreWorkspace() {
  try {
    const saved = sessionStorage.getItem(returnPathKey);
    sessionStorage.removeItem(returnPathKey);
    if (!saved || location.pathname !== "/") return;
    const url = new URL(saved, location.origin);
    if (url.origin === location.origin && workspacePath.test(url.pathname))
      location.replace(url.pathname + url.search);
  } catch {
    /* Without a return path the dashboard is still available. */
  }
}

export function Account({
  session,
  onLogout,
  dirty,
}: {
  session: Session;
  onLogout: () => void;
  dirty: boolean;
}) {
  const [signingOut, setSigningOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);

  async function logout() {
    if (dirty && !window.confirm("还有尚未保存的修改，确定要退出登录吗？"))
      return;
    setSigningOut(true);
    setLogoutFailed(false);
    try {
      const response = await fetch(`${authPath}/logout`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error("Logout failed");
      onLogout();
    } catch {
      setLogoutFailed(true);
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="account" role="group" aria-label="GitHub 账号" lang="zh-CN">
      {session.kind === "loading" && (
        <span role="status">正在检查登录状态</span>
      )}
      {session.kind === "unavailable" && (
        <span role="status">登录暂不可用</span>
      )}
      {session.kind === "signedOut" && (
        <a
          className="button primary"
          href={`${authPath}/github`}
          onClick={rememberWorkspace}
        >
          <Github aria-hidden="true" size={16} />
          使用 GitHub 登录
        </a>
      )}
      {session.kind === "signedIn" && (
        <>
          <span className="account-login" title={session.login}>
            <Github aria-hidden="true" size={16} />
            {session.login}
          </span>
          <button
            className="button quiet"
            type="button"
            disabled={signingOut}
            onClick={() => void logout()}
          >
            <LogOut aria-hidden="true" size={16} />
            {signingOut ? "正在退出" : "退出"}
          </button>
          {logoutFailed && (
            <span className="account-error" role="status">
              退出失败，请重试
            </span>
          )}
        </>
      )}
    </div>
  );
}
