export type CloudConfig = {
  issuer: string;
  clientId: string;
  apiBaseUrl: string;
  redirectUri: string;
  postLogoutRedirectUri: string;
};

const DEFAULT_ISSUER = "https://auth.benchfinity.com/application/o/benchfinity-workbench/";
const DEFAULT_CLIENT_ID = "benchfinity-workbench";
const DEFAULT_API_BASE_URL = "https://api.benchfinity.com";

function normalizeTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function resolveCloudConfig(origin: string): CloudConfig {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
  const issuer = normalizeTrailingSlash((env.VITE_AUTH_ISSUER ?? DEFAULT_ISSUER).trim());
  const clientId = (env.VITE_AUTH_CLIENT_ID ?? DEFAULT_CLIENT_ID).trim();
  const apiBaseUrl = stripTrailingSlash((env.VITE_API_BASE_URL ?? DEFAULT_API_BASE_URL).trim());
  const baseOrigin = stripTrailingSlash(origin);

  return {
    issuer,
    clientId,
    apiBaseUrl,
    redirectUri: `${baseOrigin}/auth/callback`,
    postLogoutRedirectUri: `${baseOrigin}/`,
  };
}
