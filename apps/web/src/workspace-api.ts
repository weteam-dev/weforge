import { useEffect, useState } from "react";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Workspace request failed");
    this.status = status;
  }
}

export async function request<T>(
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(path, {
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.json();
}

export function errorMessage(error: unknown, context?: "file" | "member") {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return context === "file"
          ? "请输入有效的根目录文件名。"
          : "输入格式有误，请检查后重试。";
      case 401:
        return "登录已过期，请重新登录。";
      case 403:
        return "当前账号没有执行此操作的权限。";
      case 404:
        return context === "member"
          ? "找不到该 GitHub 用户。请确认用户名，并请对方先登录一次 WeForge。"
          : "无法访问这个工作区。请向所有者确认链接和成员权限。";
      case 409:
        return context === "member"
          ? "无法修改此成员的权限，请确认账号以及所有者身份。"
          : "同名文件已存在。";
    }
  }
  return "请求失败，请检查网络和服务状态后重试。";
}

export function useResource<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    request<T>(path, undefined, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) {
          setData(value);
          setError(undefined);
        }
      },
      (reason: Error) => {
        if (!controller.signal.aborted) {
          setError(reason);
          if (
            reason instanceof ApiError &&
            [401, 403, 404].includes(reason.status)
          )
            setData(undefined);
        }
      },
    );
    return () => controller.abort();
  }, [path, version]);
  return {
    data,
    setData,
    error,
    refresh: () => setVersion((value) => value + 1),
  };
}
