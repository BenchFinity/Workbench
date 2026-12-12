import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudConfig } from "./config";
import {
  base64UrlEncode,
  buildSignInUrl,
  buildSignOutUrl,
  clearDiscoveryCache,
  completeSignInCallback,
  computePkceChallenge,
  decodeJwtPayload,
  ensureFreshSession,
  extractUserFromTokens,
  loadStoredSession,
  SessionExpiredError,
  type CloudSession,
} from "./oidc";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
  return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(payload)}.signature`;
}

const TEST_CONFIG: CloudConfig = {
  issuer: "https://auth.benchfinity.com/application/o/benchfinity-workbench/",
  clientId: "benchfinity-workbench",
  apiBaseUrl: "https://api.benchfinity.com",
  redirectUri: "https://workbench.benchfinity.com/auth/callback",
  postLogoutRedirectUri: "https://workbench.benchfinity.com/",
};

const DISCOVERY_DOC = {
  issuer: TEST_CONFIG.issuer,
  authorization_endpoint: "https://auth.benchfinity.com/application/o/authorize/",
  token_endpoint: "https://auth.benchfinity.com/application/o/token/",
  end_session_endpoint: "https://auth.benchfinity.com/application/o/benchfinity-workbench/end-session/",
};

describe("OIDC PKCE client", () => {
  beforeEach(() => {
    clearDiscoveryCache();
  });

  it("computes RFC 7636 S256 PKCE code challenge", async () => {
    // RFC 7636 Appendix B test vector
    const challenge = await computePkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("completes full PKCE sign-in round trip and validates state & nonce", async () => {
    const storage = makeMemoryStorage();
    let capturedNonce = "";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(".well-known/openid-configuration")) {
        return new Response(JSON.stringify(DISCOVERY_DOC), { status: 200 });
      }
      if (url === DISCOVERY_DOC.token_endpoint) {
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("authorization_code");
        expect(body.get("client_id")).toBe("benchfinity-workbench");
        expect(body.get("code")).toBe("auth-code-123");
        expect(body.get("code_verifier")).toBeTruthy();
        const idToken = fakeJwt({
          email: "james@kof22.com",
          name: "James Maes",
          groups: ["benchfinity-server-users", "benchfinity-server-platform-admin"],
          nonce: capturedNonce,
        });
        return new Response(
          JSON.stringify({
            access_token: fakeJwt({ email: "james@kof22.com" }),
            id_token: idToken,
            refresh_token: "rt-1",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const signInUrl = await buildSignInUrl(TEST_CONFIG, storage, fetchMock);
    const parsedUrl = new URL(signInUrl);
    expect(parsedUrl.origin + parsedUrl.pathname).toBe(DISCOVERY_DOC.authorization_endpoint);
    expect(parsedUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = parsedUrl.searchParams.get("state")!;
    capturedNonce = parsedUrl.searchParams.get("nonce")!;

    const session = await completeSignInCallback(
      TEST_CONFIG,
      `?code=auth-code-123&state=${encodeURIComponent(state)}`,
      storage,
      fetchMock,
    );

    expect(session.user).toEqual({
      email: "james@kof22.com",
      name: "James Maes",
      groups: ["benchfinity-server-users", "benchfinity-server-platform-admin"],
    });
    expect(loadStoredSession(storage)?.accessToken).toBe(session.accessToken);
  });

  it("rejects callback with mismatched state", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(DISCOVERY_DOC), { status: 200 }),
    ) as unknown as typeof fetch;

    await buildSignInUrl(TEST_CONFIG, storage, fetchMock);
    await expect(
      completeSignInCallback(TEST_CONFIG, "?code=abc&state=wrong-state", storage, fetchMock),
    ).rejects.toThrow(/state mismatch/i);
  });

  it("refreshes an expiring session and expires cleanly if refresh fails", async () => {
    const storage = makeMemoryStorage();
    const expiring: CloudSession = {
      accessToken: fakeJwt({ email: "james@kof22.com" }),
      idToken: fakeJwt({ email: "james@kof22.com", name: "James" }),
      refreshToken: "rt-old",
      expiresAt: Date.now() + 10_000,
      user: { email: "james@kof22.com", name: "James", groups: [] },
    };

    const okFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith(".well-known/openid-configuration")) {
        return new Response(JSON.stringify(DISCOVERY_DOC), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          access_token: fakeJwt({ email: "james@kof22.com" }),
          refresh_token: "rt-new",
          expires_in: 7200,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const refreshed = await ensureFreshSession(TEST_CONFIG, expiring, storage, okFetch);
    expect(refreshed.refreshToken).toBe("rt-new");
    expect(refreshed.expiresAt).toBeGreaterThan(Date.now() + 3600_000);

    const failFetch = vi.fn(async () => new Response("invalid_grant", { status: 400 })) as unknown as typeof fetch;
    await expect(ensureFreshSession(TEST_CONFIG, expiring, storage, failFetch)).rejects.toBeInstanceOf(
      SessionExpiredError,
    );
    expect(loadStoredSession(storage)).toBeNull();
  });

  it("builds sign-out URL with post_logout_redirect_uri and clears storage", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(DISCOVERY_DOC), { status: 200 }),
    ) as unknown as typeof fetch;
    const session: CloudSession = {
      accessToken: fakeJwt({ email: "james@kof22.com" }),
      idToken: fakeJwt({ email: "james@kof22.com" }),
      expiresAt: Date.now() + 3600_000,
      user: { email: "james@kof22.com", name: "James", groups: [] },
    };

    const url = await buildSignOutUrl(TEST_CONFIG, session, storage, fetchMock);
    expect(url).toContain(DISCOVERY_DOC.end_session_endpoint);
    expect(url).toContain("post_logout_redirect_uri=https%3A%2F%2Fworkbench.benchfinity.com%2F");
    expect(loadStoredSession(storage)).toBeNull();
  });

  it("decodes UTF-8 claims cleanly", () => {
    const token = fakeJwt({ email: "user@benchfinity.com", name: "José", groups: ["benchfinity-server-users"] });
    expect(decodeJwtPayload(token).name).toBe("José");
    expect(extractUserFromTokens(token).name).toBe("José");
  });
});
