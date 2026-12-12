import type { CloudConfig } from "./config";

export type OidcDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
};

export type CloudUser = {
  email: string;
  name: string;
  groups: string[];
};

export type CloudSession = {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresAt: number;
  user: CloudUser;
};

type PendingAuth = {
  state: string;
  nonce: string;
  verifier: string;
  createdAt: number;
};

const OIDC_PENDING_SLOT = "benchfinity.oidc.pending";
const OIDC_SESSION_SLOT = "benchfinity.oidc.session";
const OIDC_SCOPES = "openid profile email offline_access";
const REFRESH_SKEW_MS = 90_000;

const discoveryCache = new Map<string, OidcDiscovery>();

export class SessionExpiredError extends Error {
  constructor(message = "Your session has expired. Please sign in again.") {
    super(message);
    this.name = "SessionExpiredError";
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function computePkceChallenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return base64UrlEncode(new Uint8Array(digest));
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length < 2) {
    throw new Error("Invalid JWT format");
  }
  const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  const json = new TextDecoder().decode(bytes);
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JWT payload is not an object");
  }
  return parsed as Record<string, unknown>;
}

export function extractUserFromTokens(accessToken: string, idToken?: string): CloudUser {
  const claims = idToken ? decodeJwtPayload(idToken) : decodeJwtPayload(accessToken);
  const email = typeof claims.email === "string" && claims.email.trim().length > 0 ? claims.email.trim() : null;
  if (!email) {
    throw new Error("Identity token is missing an email claim.");
  }
  const name =
    typeof claims.name === "string" && claims.name.trim().length > 0
      ? claims.name.trim()
      : typeof claims.preferred_username === "string" && claims.preferred_username.trim().length > 0
        ? claims.preferred_username.trim()
        : email;
  const groups = Array.isArray(claims.groups)
    ? claims.groups.filter((item): item is string => typeof item === "string")
    : [];
  return { email, name, groups };
}

export async function discoverOidc(issuer: string, fetchImpl: typeof fetch = fetch): Promise<OidcDiscovery> {
  const cached = discoveryCache.get(issuer);
  if (cached) {
    return cached;
  }
  const url = `${issuer}.well-known/openid-configuration`;
  const response = await fetchImpl(url, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`OIDC discovery failed (HTTP ${response.status}).`);
  }
  const doc = (await response.json()) as Partial<OidcDiscovery>;
  if (!doc.authorization_endpoint || !doc.token_endpoint) {
    throw new Error("OIDC discovery document is missing required endpoints.");
  }
  const discovery: OidcDiscovery = {
    issuer: doc.issuer ?? issuer,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    end_session_endpoint: doc.end_session_endpoint,
  };
  discoveryCache.set(issuer, discovery);
  return discovery;
}

export function clearDiscoveryCache(): void {
  discoveryCache.clear();
}

export function loadStoredSession(storage: Storage | undefined = getSessionStorage()): CloudSession | null {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(OIDC_SESSION_SLOT);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<CloudSession>;
    if (!parsed.accessToken || !parsed.user?.email || typeof parsed.expiresAt !== "number") {
      return null;
    }
    return parsed as CloudSession;
  } catch {
    return null;
  }
}

export function saveStoredSession(
  session: CloudSession | null,
  storage: Storage | undefined = getSessionStorage(),
): void {
  if (!storage) {
    return;
  }
  try {
    if (!session) {
      storage.removeItem(OIDC_SESSION_SLOT);
    } else {
      storage.setItem(OIDC_SESSION_SLOT, JSON.stringify(session));
    }
  } catch {
    // Storage unavailable (private browsing / restricted storage); keep in-memory state only.
  }
}

export async function buildSignInUrl(
  config: CloudConfig,
  storage: Storage | undefined = getSessionStorage(),
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const discovery = await discoverOidc(config.issuer, fetchImpl);
  const verifier = generateRandomToken(32);
  const challenge = await computePkceChallenge(verifier);
  const state = generateRandomToken(24);
  const nonce = generateRandomToken(24);

  const pending: PendingAuth = {
    state,
    nonce,
    verifier,
    createdAt: Date.now(),
  };
  storage?.setItem(OIDC_PENDING_SLOT, JSON.stringify(pending));

  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: OIDC_SCOPES,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${discovery.authorization_endpoint}?${params.toString()}`;
}

export async function completeSignInCallback(
  config: CloudConfig,
  search: string,
  storage: Storage | undefined = getSessionStorage(),
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSession> {
  const params = new URLSearchParams(search);
  const error = params.get("error");
  if (error) {
    const description = params.get("error_description");
    storage?.removeItem(OIDC_PENDING_SLOT);
    throw new Error(description ? `${error}: ${description}` : error);
  }

  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state) {
    throw new Error("Missing authorization code or state in sign-in callback.");
  }

  const rawPending = storage?.getItem(OIDC_PENDING_SLOT);
  storage?.removeItem(OIDC_PENDING_SLOT);
  if (!rawPending) {
    throw new Error("Sign-in session expired before callback completed. Please try signing in again.");
  }
  const pending = JSON.parse(rawPending) as PendingAuth;
  if (pending.state !== state) {
    throw new Error("Sign-in state mismatch. Please try signing in again.");
  }

  const discovery = await discoverOidc(config.issuer, fetchImpl);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code,
    redirect_uri: config.redirectUri,
    code_verifier: pending.verifier,
  });

  const tokenResp = await fetchImpl(discovery.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });

  if (!tokenResp.ok) {
    throw new Error(`Token exchange failed (HTTP ${tokenResp.status}).`);
  }

  const tokens = (await tokenResp.json()) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) {
    throw new Error("Identity provider response did not include an access token.");
  }

  if (tokens.id_token) {
    const idClaims = decodeJwtPayload(tokens.id_token);
    if (idClaims.nonce && idClaims.nonce !== pending.nonce) {
      throw new Error("Identity token nonce mismatch.");
    }
  }

  const user = extractUserFromTokens(tokens.access_token, tokens.id_token);
  const expiresInSec = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? tokens.expires_in : 3600;
  const session: CloudSession = {
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + expiresInSec * 1000,
    user,
  };
  saveStoredSession(session, storage);
  return session;
}

export async function ensureFreshSession(
  config: CloudConfig,
  session: CloudSession,
  storage: Storage | undefined = getSessionStorage(),
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSession> {
  if (Date.now() + REFRESH_SKEW_MS < session.expiresAt) {
    return session;
  }
  if (!session.refreshToken) {
    saveStoredSession(null, storage);
    throw new SessionExpiredError();
  }

  const discovery = await discoverOidc(config.issuer, fetchImpl);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: config.clientId,
    refresh_token: session.refreshToken,
  });

  const response = await fetchImpl(discovery.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });

  if (!response.ok) {
    saveStoredSession(null, storage);
    throw new SessionExpiredError();
  }

  const tokens = (await response.json()) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) {
    saveStoredSession(null, storage);
    throw new SessionExpiredError();
  }

  const next: CloudSession = {
    accessToken: tokens.access_token,
    idToken: tokens.id_token ?? session.idToken,
    refreshToken: tokens.refresh_token ?? session.refreshToken,
    expiresAt: Date.now() + (typeof tokens.expires_in === "number" ? tokens.expires_in : 3600) * 1000,
    user: extractUserFromTokens(tokens.access_token, tokens.id_token ?? session.idToken),
  };
  saveStoredSession(next, storage);
  return next;
}

export async function buildSignOutUrl(
  config: CloudConfig,
  session: CloudSession | null,
  storage: Storage | undefined = getSessionStorage(),
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  saveStoredSession(null, storage);
  storage?.removeItem(OIDC_PENDING_SLOT);
  try {
    const discovery = await discoverOidc(config.issuer, fetchImpl);
    if (!discovery.end_session_endpoint) {
      return null;
    }
    const params = new URLSearchParams({
      post_logout_redirect_uri: config.postLogoutRedirectUri,
    });
    if (session?.idToken) {
      params.set("id_token_hint", session.idToken);
    }
    return `${discovery.end_session_endpoint}?${params.toString()}`;
  } catch {
    return null;
  }
}

function getSessionStorage(): Storage | undefined {
  return typeof window !== "undefined" ? window.sessionStorage : undefined;
}
