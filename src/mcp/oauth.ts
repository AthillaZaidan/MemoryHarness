import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isJsonObject, readText, type JsonObject } from "../cli-lane/cli-runner.js";
import { readJson, writePrivateJson } from "../core/project-grants.js";
import type { FetchImpl } from "../web/fetch-page.js";
import type { McpOAuthSettings } from "./config.js";
import type { McpAuthorizer } from "./http-transport.js";

const LOOPBACK = "127.0.0.1";
const CALLBACK_PATH = "/callback";
const SIGN_IN_TIMEOUT_MS = 300_000;
const HTTP_TIMEOUT_MS = 20_000;
const EXPIRY_MARGIN_MS = 60_000;

interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

interface OAuthClient {
  clientId: string;
  clientSecret?: string;
  authMethod: "none" | "client_secret_basic" | "client_secret_post";
}

interface StoredCredentials {
  issuer: string;
  tokenEndpoint: string;
  resource: string;
  client: OAuthClient;
  tokens: StoredTokens;
}

export interface SignInOptions {
  serverUrl: string;
  store: McpCredentialStore;
  settings?: McpOAuthSettings;
  challenge?: string;
  onUrl: (url: string) => void;
  readRedirect?: (signal: AbortSignal) => Promise<string | undefined>;
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

interface ServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  authMethods: string[];
  scopes: string[];
  announcesIssuer: boolean;
}

export class McpCredentialStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  read(serverUrl: string): StoredCredentials | undefined {
    const entry = this.readAll()[serverUrl];
    return isJsonObject(entry) && isJsonObject(entry["tokens"])
      ? (entry as unknown as StoredCredentials)
      : undefined;
  }

  write(serverUrl: string, credentials: StoredCredentials): void {
    this.save({ ...this.readAll(), [serverUrl]: credentials });
  }

  remove(serverUrl: string): boolean {
    const { [serverUrl]: removed, ...rest } = this.readAll();
    if (removed === undefined) return false;
    this.save(rest);
    return true;
  }

  private readAll(): JsonObject {
    const content = readJson(this.filePath);
    const servers = isJsonObject(content) ? content["servers"] : undefined;
    return isJsonObject(servers) ? servers : {};
  }

  private save(servers: JsonObject): void {
    writePrivateJson(this.filePath, { version: 1, servers });
  }
}

function requireSecureUrl(value: unknown, label: string): string {
  const text = readText(value);
  if (!text || !URL.canParse(text)) throw new Error(`the ${label} is missing or not a URL`);
  const { protocol, hostname } = new URL(text);
  const isLocal = ["localhost", LOOPBACK, "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && isLocal)) {
    throw new Error(`the ${label} does not use https`);
  }
  return text;
}

async function getJson(url: string, fetchImpl: FetchImpl): Promise<JsonObject | undefined> {
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const value: unknown = await response.json();
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readChallenge(challenge = ""): { metadataUrl?: string; scope?: string } {
  const read = (name: string): string | undefined => {
    const match = new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^\\s,]+))`, "i").exec(challenge);
    return match?.[1] ?? match?.[2];
  };
  return { metadataUrl: read("resource_metadata"), scope: read("scope") };
}

function canonicalResource(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.hash = "";
  return url.pathname === "/" && !url.search ? url.origin : url.href;
}

async function findResource(serverUrl: string, challenge: string | undefined, fetchImpl: FetchImpl) {
  const { origin, pathname } = new URL(serverUrl);
  const { metadataUrl } = readChallenge(challenge);
  const suffix = pathname.replace(/\/+$/, "");
  const candidates = [
    ...(metadataUrl ? [requireSecureUrl(metadataUrl, "resource metadata URL")] : []),
    ...(suffix ? [`${origin}/.well-known/oauth-protected-resource${suffix}`] : []),
    `${origin}/.well-known/oauth-protected-resource`,
  ];
  for (const candidate of candidates) {
    const metadata = await getJson(candidate, fetchImpl);
    if (!metadata) continue;
    const resource = readText(metadata["resource"]);
    if (resource && URL.canParse(resource) && new URL(resource).origin !== origin) {
      throw new Error(`the server's metadata describes another resource: ${resource}`);
    }
    const servers = metadata["authorization_servers"];
    const scopes = metadata["scopes_supported"];
    return {
      resource: resource ?? canonicalResource(serverUrl),
      issuer: Array.isArray(servers) ? readText(servers[0]) : undefined,
      scopes: Array.isArray(scopes) ? scopes.map(String) : [],
    };
  }
  return { resource: canonicalResource(serverUrl), issuer: undefined, scopes: [] };
}

async function findServer(issuer: string, fetchImpl: FetchImpl): Promise<ServerMetadata> {
  requireSecureUrl(issuer, "authorization server URL");
  const { origin, pathname } = new URL(issuer);
  const suffix = pathname.replace(/\/+$/, "");
  const candidates = [
    `${origin}/.well-known/oauth-authorization-server${suffix}`,
    `${origin}/.well-known/openid-configuration${suffix}`,
    ...(suffix ? [`${origin}${suffix}/.well-known/openid-configuration`] : []),
  ];
  const trim = (text: string): string => text.replace(/\/$/, "");
  for (const candidate of candidates) {
    const metadata = await getJson(candidate, fetchImpl);
    if (!metadata) continue;
    const named = readText(metadata["issuer"]);
    if (named === undefined || trim(named) !== trim(issuer)) {
      throw new Error(`the metadata of ${issuer} names another issuer`);
    }
    const methods = metadata["code_challenge_methods_supported"];
    if (Array.isArray(methods) && !methods.includes("S256")) {
      throw new Error(`${issuer} does not support PKCE with S256`);
    }
    const listOf = (key: string): string[] => {
      const value = metadata[key];
      return Array.isArray(value) ? value.map(String) : [];
    };
    return {
      issuer: named,
      authorizationEndpoint: requireSecureUrl(
        metadata["authorization_endpoint"],
        "authorization endpoint",
      ),
      tokenEndpoint: requireSecureUrl(metadata["token_endpoint"], "token endpoint"),
      registrationEndpoint: metadata["registration_endpoint"]
        ? requireSecureUrl(metadata["registration_endpoint"], "registration endpoint")
        : undefined,
      authMethods: listOf("token_endpoint_auth_methods_supported"),
      scopes: listOf("scopes_supported"),
      announcesIssuer: metadata["authorization_response_iss_parameter_supported"] === true,
    };
  }
  throw new Error(`${issuer} does not publish OAuth metadata`);
}

function chooseAuthMethod(methods: readonly string[], hasSecret: boolean): OAuthClient["authMethod"] {
  if (!hasSecret) return "none";
  if (methods.length === 0 || methods.includes("client_secret_basic")) return "client_secret_basic";
  return "client_secret_post";
}

async function registerClient(
  metadata: ServerMetadata,
  redirectUri: string,
  scope: string | undefined,
  fetchImpl: FetchImpl,
): Promise<OAuthClient> {
  if (!metadata.registrationEndpoint) {
    throw new Error(
      `${metadata.issuer} does not register clients by itself. Create an OAuth client there and set oauth.clientId for this server.`,
    );
  }
  const response = await fetchImpl(metadata.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "MemoryHarness",
      application_type: "native",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope ? { scope } : {}),
    }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const body: unknown = await response.json().catch(() => undefined);
  const clientId = isJsonObject(body) ? readText(body["client_id"]) : undefined;
  if (!response.ok || !clientId || !isJsonObject(body)) {
    throw new Error(`client registration failed: ${describeOAuthError(body, response.status)}`);
  }
  const clientSecret = readText(body["client_secret"]);
  const method = readText(body["token_endpoint_auth_method"]);
  return {
    clientId,
    clientSecret,
    authMethod: chooseAuthMethod(method ? [method] : metadata.authMethods, Boolean(clientSecret)),
  };
}

function describeOAuthError(body: unknown, status: number): string {
  const { error, error_description: description } = isJsonObject(body) ? body : {};
  return [readText(error), readText(description)].filter(Boolean).join(": ") || `HTTP ${status}`;
}

async function requestTokens(
  tokenEndpoint: string,
  { clientId, clientSecret, authMethod }: OAuthClient,
  grant: Record<string, string>,
  { fetchImpl, now }: { fetchImpl: FetchImpl; now: () => number },
): Promise<StoredTokens> {
  const form = new URLSearchParams(grant);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (authMethod === "client_secret_basic") {
    const pair = [clientId, clientSecret ?? ""].map(encodeURIComponent).join(":");
    headers["authorization"] = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else {
    form.set("client_id", clientId);
    if (clientSecret && authMethod === "client_secret_post") form.set("client_secret", clientSecret);
  }
  const response = await fetchImpl(tokenEndpoint, {
    method: "POST",
    headers,
    body: form.toString(),
    redirect: "error",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const body: unknown = await response.json().catch(() => undefined);
  const accessToken = isJsonObject(body) ? readText(body["access_token"]) : undefined;
  if (!response.ok || !accessToken || !isJsonObject(body)) {
    throw new Error(`the token request failed: ${describeOAuthError(body, response.status)}`);
  }
  const lifetime = Number(body["expires_in"]);
  return {
    accessToken,
    refreshToken: readText(body["refresh_token"]),
    expiresAt: Number.isFinite(lifetime) && lifetime > 0 ? now() + lifetime * 1_000 : undefined,
    scope: readText(body["scope"]),
  };
}

function readCallback(
  text: string,
  { state, metadata }: { state: string; metadata: ServerMetadata },
): string {
  const params = new URL(text, `http://${LOOPBACK}`).searchParams;
  if (params.get("state") !== state) throw new Error("the sign-in answer has the wrong state");
  const issuer = params.get("iss");
  if (issuer === null ? metadata.announcesIssuer : issuer !== metadata.issuer) {
    throw new Error("the sign-in answer came from another issuer");
  }
  const error = params.get("error");
  if (error) {
    const detail = params.get("error_description");
    throw new Error(`the sign-in was refused: ${detail ? `${error}: ${detail}` : error}`);
  }
  const code = params.get("code");
  if (!code) throw new Error("the sign-in answer has no code");
  return code;
}

function listenForCallback(port: number): Promise<{ server: Server; received: Promise<string> }> {
  return new Promise((resolve, reject) => {
    let accept = (_url: string): void => undefined;
    const received = new Promise<string>((settle) => {
      accept = settle;
    });
    const server = createServer((request, response) => {
      const isCallback = request.url?.startsWith(`${CALLBACK_PATH}?`) ?? false;
      response.writeHead(isCallback ? 200 : 404, {
        "content-type": "text/plain; charset=utf-8",
        connection: "close",
      });
      response.end(isCallback ? "You can close this tab and return to the terminal." : "Not found");
      if (isCallback) accept(request.url!);
    });
    server.once("error", reject);
    server.listen(port, LOOPBACK, () => resolve({ server, received }));
  });
}

export async function signInToMcpServer(options: SignInOptions): Promise<void> {
  const { serverUrl, store, settings = {}, challenge, onUrl, readRedirect } = options;
  const { fetchImpl = fetch, env = process.env, now = Date.now } = options;
  requireSecureUrl(serverUrl, "server URL");
  const resource = await findResource(serverUrl, challenge, fetchImpl);
  const metadata = await findServer(resource.issuer ?? new URL(serverUrl).origin, fetchImpl);
  const wanted =
    settings.scopes?.join(" ") ?? readChallenge(challenge).scope ?? resource.scopes.join(" ");
  const needsOffline =
    wanted && metadata.scopes.includes("offline_access") && !/\boffline_access\b/.test(wanted);
  const scope = `${wanted}${needsOffline ? " offline_access" : ""}` || undefined;

  const { server, received } = await listenForCallback(settings.redirectPort ?? 0);
  const finished = new AbortController();
  const timeout = AbortSignal.timeout(SIGN_IN_TIMEOUT_MS);
  try {
    const { port } = server.address() as AddressInfo;
    const redirectUri = `http://${LOOPBACK}:${port}${CALLBACK_PATH}`;
    const secret = settings.clientSecretEnv ? readText(env[settings.clientSecretEnv]) : undefined;
    const client: OAuthClient = settings.clientId
      ? {
          clientId: settings.clientId,
          clientSecret: secret,
          authMethod: chooseAuthMethod(metadata.authMethods, Boolean(secret)),
        }
      : await registerClient(metadata, redirectUri, scope, fetchImpl);
    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    const url = new URL(metadata.authorizationEndpoint);
    const parameters: Record<string, string | undefined> = {
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: resource.resource,
      scope,
    };
    for (const [name, value] of Object.entries(parameters)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    onUrl(url.href);
    const stop = AbortSignal.any([
      finished.signal,
      timeout,
      ...(options.signal ? [options.signal] : []),
    ]);
    const cancelled = new Promise<never>((_resolve, reject) => {
      const cancel = (): void =>
        reject(new Error(timeout.aborted ? "the sign-in timed out" : "the sign-in was cancelled"));
      if (stop.aborted) cancel();
      else stop.addEventListener("abort", cancel, { once: true });
    });
    cancelled.catch(() => undefined);
    const pasted = readRedirect?.(stop).then((text) => {
      if (text?.trim()) return text.trim();
      return new Promise<string>(() => undefined);
    });
    pasted?.catch(() => undefined);
    const answer = await Promise.race([received, cancelled, ...(pasted ? [pasted] : [])]);
    const tokens = await requestTokens(
      metadata.tokenEndpoint,
      client,
      {
        grant_type: "authorization_code",
        code: readCallback(answer, { state, metadata }),
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: resource.resource,
      },
      { fetchImpl, now },
    );
    store.write(serverUrl, {
      issuer: metadata.issuer,
      tokenEndpoint: metadata.tokenEndpoint,
      resource: resource.resource,
      client,
      tokens: { scope, ...tokens },
    });
  } finally {
    finished.abort();
    server.close();
    server.closeAllConnections();
  }
}

export class StoredTokenAuthorizer implements McpAuthorizer {
  private readonly serverUrl: string;
  private readonly store: McpCredentialStore;
  private readonly fetchImpl: FetchImpl;
  private readonly now: () => number;
  private refreshing: Promise<boolean> | undefined;

  constructor(options: {
    serverUrl: string;
    store: McpCredentialStore;
    fetchImpl?: FetchImpl;
    now?: () => number;
  }) {
    this.serverUrl = options.serverUrl;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async token(): Promise<string | undefined> {
    const tokens = this.store.read(this.serverUrl)?.tokens;
    const { expiresAt, refreshToken } = tokens ?? {};
    if (expiresAt !== undefined && refreshToken && expiresAt - EXPIRY_MARGIN_MS < this.now()) {
      await this.refreshOnce();
    }
    return this.store.read(this.serverUrl)?.tokens.accessToken;
  }

  async refresh(rejected: string | undefined): Promise<boolean> {
    const current = this.store.read(this.serverUrl)?.tokens.accessToken;
    if (current !== undefined && current !== rejected) return true;
    return current === undefined ? false : this.refreshOnce();
  }

  private refreshOnce(): Promise<boolean> {
    this.refreshing ??= this.exchange().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async exchange(): Promise<boolean> {
    const credentials = this.store.read(this.serverUrl);
    const refreshToken = credentials?.tokens.refreshToken;
    if (!credentials || !refreshToken) return false;
    try {
      const tokens = await requestTokens(
        credentials.tokenEndpoint,
        credentials.client,
        { grant_type: "refresh_token", refresh_token: refreshToken, resource: credentials.resource },
        { fetchImpl: this.fetchImpl, now: this.now },
      );
      this.store.write(this.serverUrl, {
        ...credentials,
        tokens: {
          scope: credentials.tokens.scope,
          ...tokens,
          refreshToken: tokens.refreshToken ?? refreshToken,
        },
      });
      return true;
    } catch {
      const latest = this.store.read(this.serverUrl)?.tokens.accessToken;
      return latest !== undefined && latest !== credentials.tokens.accessToken;
    }
  }
}
