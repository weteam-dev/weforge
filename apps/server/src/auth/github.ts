import { createHash } from "node:crypto";

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  organization: string;
  origin: string;
}

export function readAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): AuthConfig | null {
  const {
    GITHUB_CLIENT_ID: clientId,
    GITHUB_CLIENT_SECRET: clientSecret,
    GITHUB_ORGANIZATION: organization,
    APP_ORIGIN: origin,
  } = env;
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret || !organization || !origin)
    throw new Error(
      "GitHub login requires GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_ORGANIZATION and APP_ORIGIN",
    );
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(organization))
    throw new Error("GITHUB_ORGANIZATION must be an organization login");
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("APP_ORIGIN must be an HTTPS origin or local HTTP origin");
  return { clientId, clientSecret, organization, origin: url.origin };
}

const callbackPath = "/api/v1/auth/github/callback";

export function authorizationUrl(
  config: AuthConfig,
  state: string,
  verifier: string,
) {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.origin + callbackPath,
    scope: "read:org",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

export async function githubMember(
  config: AuthConfig,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch,
) {
  const options = {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  } as const;
  const exchange = await fetchImpl(
    "https://github.com/login/oauth/access_token",
    {
      ...options,
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.origin + callbackPath,
        code,
        code_verifier: verifier,
      }),
    },
  );
  if (!exchange.ok) {
    await exchange.body?.cancel();
    throw new Error("GitHub token exchange unavailable");
  }
  const token = await exchange.json();
  if (token?.error === "bad_verification_code") return null;
  if (typeof token?.access_token !== "string" || !token.access_token)
    throw new Error("GitHub did not return a token");
  const apiOptions = {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token.access_token,
      "User-Agent": "WeForge",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  };
  const membership = await fetchImpl(
    "https://api.github.com/user/memberships/orgs/" +
      encodeURIComponent(config.organization),
    apiOptions,
  );
  if (!membership.ok) {
    await membership.body?.cancel();
    if (membership.status === 404) return null;
    throw new Error("GitHub membership check unavailable");
  }
  if ((await membership.json())?.state !== "active") return null;
  const profile = await fetchImpl("https://api.github.com/user", apiOptions);
  if (!profile.ok) {
    await profile.body?.cancel();
    throw new Error("GitHub profile unavailable");
  }
  const user = await profile.json();
  if (
    !Number.isSafeInteger(user?.id) ||
    user.id <= 0 ||
    typeof user.login !== "string" ||
    !user.login ||
    user.login.length > 255
  )
    throw new Error("Invalid GitHub user");
  return { id: user.id as number, login: user.login as string };
}
