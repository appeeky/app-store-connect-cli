import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { AscError, AuthError, ValidationError } from "./errors.js";
import { loadPrivateKey } from "./auth.js";

/**
 * Apple Ads Platform API (https://api.ads.apple.com/v1) on your own API user.
 *
 * Make the API user in Apple Ads → Account Settings → API. You upload a
 * public key there and get a client id, team id and key id back. The private
 * EC key stays with you, next to the App Store Connect key.
 *
 * The Campaign Management API v5 (api.searchads.apple.com/api/v5) stops
 * working on January 26, 2027. v5 paths are refused with a message that
 * points to the Platform path shape. Sign-in is unchanged: the same OAuth
 * client-credentials grant with scope `searchadsorg`. Requests carry
 * `X-AP-Context: adAccountId=…` instead of `orgId=…`.
 */

export const SEARCH_ADS_BASE_URL = "https://api.ads.apple.com";
/** The retired Campaign Management API host. Only used to explain the move. */
export const SEARCH_ADS_V5_BASE_URL = "https://api.searchads.apple.com";
/** The day Apple turns off the Campaign Management API v5. */
export const SEARCH_ADS_V5_SHUTDOWN_DATE = "2027-01-26";
export const SEARCH_ADS_TOKEN_URL = "https://appleid.apple.com/auth/oauth2/token";
export const SEARCH_ADS_AUDIENCE = "https://appleid.apple.com";
export const SEARCH_ADS_SCOPE = "searchadsorg";
/** Apple allows up to 180 days; a short secret is enough for one CLI run. */
const CLIENT_SECRET_LIFETIME_SECONDS = 3000;

/** The `searchAds` block of a config account. */
export interface SearchAdsAccountConfig {
  clientId: string;
  /** Defaults to clientId. */
  teamId?: string;
  keyId: string;
  /** Path to the EC private key PEM (preferred). */
  privateKeyPath?: string;
  /** Inline PEM (discouraged; prefer a path). */
  privateKey?: string;
  /** Ad account id for `X-AP-Context`; when unset the CLI uses the only ad account the key reaches. */
  adAccountId?: string;
  /**
   * The v5 organization id. Still read: Apple carried v5 org ids over as ad
   * account ids, so it is used as the ad account id when `adAccountId` is unset.
   * @deprecated Use `adAccountId`.
   */
  orgId?: string;
}

export interface SearchAdsCredentials {
  clientId: string;
  teamId: string;
  keyId: string;
  /** PEM contents of the EC private key. */
  privateKey: string;
  adAccountId?: string;
  /** @deprecated Use `adAccountId`. Read as the ad account id when `adAccountId` is unset. */
  orgId?: string;
  /** Where the key came from (for messages only). */
  source?: string;
}

/** The ad account id a config block or credentials name, new field first. */
export function searchAdsAccountRef(value: { adAccountId?: string; orgId?: string } | undefined): string | undefined {
  const id = value?.adAccountId?.trim() || value?.orgId?.trim();
  return id ? id : undefined;
}

/**
 * Parse a PEM as an EC private key, with a clear message for the usual
 * mistake: passing the public key that was uploaded to Apple.
 */
export function parseSearchAdsPrivateKey(pem: string, source?: string): KeyObject {
  const where = source ? ` (${source})` : "";
  if (/-----BEGIN (RSA )?PUBLIC KEY-----/.test(pem) || /-----BEGIN CERTIFICATE-----/.test(pem)) {
    throw new AuthError(
      `The Search Ads key${where} is a public key. Use the EC private key you made for the API user, not the public key you uploaded to Apple.`,
    );
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (cause) {
    throw new AuthError(
      `Could not read the Search Ads private key${where}. Expected an EC private key PEM (BEGIN EC PRIVATE KEY or BEGIN PRIVATE KEY).`,
      cause,
    );
  }
  if (key.asymmetricKeyType !== "ec") {
    throw new AuthError(`The Search Ads key${where} is not an EC (P-256) private key.`);
  }
  return key;
}

const env1 = (env: NodeJS.ProcessEnv, name: string) => {
  const v = env[name]?.trim();
  return v ? v : undefined;
};

/** ASA_AD_ACCOUNT_ID, or the older ASA_ORG_ID. */
export function searchAdsAccountFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env1(env, "ASA_AD_ACCOUNT_ID") ?? env1(env, "ASA_ORG_ID");
}

/**
 * Read ASA_* from the environment. Returns undefined when none of
 * ASA_CLIENT_ID, ASA_KEY_ID, ASA_PRIVATE_KEY, ASA_PRIVATE_KEY_PATH is set,
 * and throws when only part of a key is set.
 */
export function searchAdsCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): SearchAdsCredentials | undefined {
  const clientId = env1(env, "ASA_CLIENT_ID");
  const keyId = env1(env, "ASA_KEY_ID");
  const inline = env1(env, "ASA_PRIVATE_KEY");
  const path = env1(env, "ASA_PRIVATE_KEY_PATH");
  const keyRef = inline ?? path;
  if (!clientId && !keyId && !keyRef) return undefined;
  const missing = [
    !clientId && "ASA_CLIENT_ID",
    !keyId && "ASA_KEY_ID",
    !keyRef && "ASA_PRIVATE_KEY or ASA_PRIVATE_KEY_PATH",
  ].filter(Boolean);
  if (missing.length) throw new AuthError(`Apple Search Ads needs ${missing.join(", ")} too.`);
  const source = inline ? "ASA_PRIVATE_KEY" : "ASA_PRIVATE_KEY_PATH";
  return {
    clientId: clientId!,
    teamId: env1(env, "ASA_TEAM_ID") ?? clientId!,
    keyId: keyId!,
    privateKey: loadPrivateKey(keyRef!),
    adAccountId: searchAdsAccountFromEnv(env),
    source,
  };
}

/** Build Search Ads credentials from a config account's `searchAds` block. */
export function searchAdsCredentialsFromConfig(accountId: string, config: SearchAdsAccountConfig): SearchAdsCredentials {
  if (!config.clientId) throw new ValidationError(`Account "${accountId}" Search Ads key has no clientId`);
  if (!config.keyId) throw new ValidationError(`Account "${accountId}" Search Ads key has no keyId`);
  const keyRef = config.privateKeyPath ?? config.privateKey;
  if (!keyRef) throw new ValidationError(`Account "${accountId}" Search Ads key has no privateKeyPath`);
  return {
    clientId: config.clientId,
    teamId: config.teamId || config.clientId,
    keyId: config.keyId,
    privateKey: loadPrivateKey(keyRef),
    adAccountId: searchAdsAccountRef(config),
    source: config.privateKeyPath ?? `account ${accountId}`,
  };
}

/**
 * The client secret Apple wants: an ES256 JWT signed with the API user's key,
 * header {alg, kid, typ} and payload {sub: clientId, aud, iss: teamId, iat, exp}.
 */
export function searchAdsClientSecret(credentials: SearchAdsCredentials, options: { now?: number } = {}): string {
  const key = parseSearchAdsPrivateKey(credentials.privateKey, credentials.source);
  const iat = Math.floor(options.now ?? Date.now() / 1000);
  const header = { alg: "ES256", kid: credentials.keyId, typ: "JWT" };
  const payload = {
    sub: credentials.clientId,
    aud: SEARCH_ADS_AUDIENCE,
    iss: credentials.teamId,
    iat,
    exp: iat + CLIENT_SECRET_LIFETIME_SECONDS,
  };
  const b64 = (v: Buffer | string) => Buffer.from(v).toString("base64url");
  const input = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64(signature)}`;
}

/** One entry of Apple Ads' `error.details[]` (code, message, info.field). */
export interface SearchAdsErrorEntry {
  messageCode?: string;
  message?: string;
  field?: string;
}

/** A non-2xx answer from Apple Ads (or a failed sign-in). */
export class SearchAdsError extends AscError {
  readonly errors: SearchAdsErrorEntry[];
  readonly method?: string;
  readonly path?: string;
  readonly body?: unknown;

  constructor(
    message: string,
    options: { status?: number; errors?: SearchAdsErrorEntry[]; method?: string; path?: string; body?: unknown; code?: string } = {},
  ) {
    super(message, { code: options.code ?? "SEARCH_ADS_ERROR", status: options.status });
    this.name = "SearchAdsError";
    this.errors = options.errors ?? [];
    this.method = options.method;
    this.path = options.path;
    this.body = options.body;
  }

  /** The shape the CLI prints with --json: `{"error": {...}}`. */
  toJSON(): Record<string, unknown> {
    const first = this.errors[0];
    return {
      code: this.code,
      status: this.status,
      message: this.message,
      ...(first?.messageCode ? { messageCode: first.messageCode } : {}),
      ...(first?.field ? { field: first.field } : {}),
      ...(this.method ? { method: this.method } : {}),
      ...(this.path ? { path: this.path } : {}),
      ...(this.errors.length ? { errors: this.errors } : {}),
    };
  }
}

export type SearchAdsMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One ad account from `GET /v1/acls`. */
export interface SearchAdsAdAccount {
  adAccountId: string;
  name?: string;
  /** The parent organization id Apple returns next to the ad account. */
  parentOrgId?: string;
  roles?: string[];
}

/** @deprecated Use `SearchAdsAdAccount`. */
export type SearchAdsOrg = SearchAdsAdAccount;

export interface SearchAdsClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  tokenUrl?: string;
  timeoutMs?: number;
  /** Send this ad account id as-is, without checking it against `/v1/acls`. */
  adAccountId?: string;
}

const V5_HINT =
  "Paths and bodies changed: lists are POST …/query with filters and pagination " +
  "(e.g. POST /v1/campaigns/query), ad groups and keywords live at the top level " +
  "(e.g. GET /v1/adgroups/{id}, POST /v1/keywords/query), and reports are POST /v1/reports/apps/<campaigns|adgroups|ads|keywords|searchterms>/query.";

function v5PathError(path: string): ValidationError {
  return new ValidationError(
    `${path} is a Campaign Management API v5 path. Apple turns v5 off on January 26, 2027, so search-ads now calls the Apple Ads Platform API (${SEARCH_ADS_BASE_URL}/v1). Use a /v1/ path instead. ${V5_HINT}`,
  );
}

/** Normalize a user path to `/v1/...` and check it stays on the Apple Ads Platform API host. */
export function normalizeSearchAdsPath(path: string): string {
  let p = path.trim();
  if (/^https?:\/\//i.test(p)) {
    const url = new URL(p);
    if (url.origin === SEARCH_ADS_V5_BASE_URL) throw v5PathError(path);
    if (url.origin !== SEARCH_ADS_BASE_URL) throw new ValidationError(`Apple Ads path must be on ${SEARCH_ADS_BASE_URL}, got ${url.origin}`);
    p = url.pathname + url.search;
  }
  if (!p.startsWith("/")) p = `/${p}`;
  if (/^\/api\/v\d+(\/|\?|$)/.test(p) || /^\/v(?!1(\/|\?|$))\d+(\/|\?|$)/.test(p)) throw v5PathError(path);
  if (!/^\/v1\//.test(p)) throw new ValidationError(`Apple Ads path must start with /v1/, got ${path}`);
  if (/(^|\/)\.\.(\/|$|\?)/.test(p.split("?")[0]!)) throw new ValidationError(`Apple Ads path must not contain "..": ${path}`);
  return p;
}

/** `/v1/acls` and `/v1/me` are org-level and take no ad account context. */
export function isSearchAdsContextFreePath(path: string): boolean {
  return /^\/v1\/(acls|me)\/?$/.test(path.split("?")[0]!);
}

/** `/v1/acls` lists the ad accounts the key reaches. */
export function isSearchAdsAclsPath(path: string): boolean {
  return /^\/v1\/acls\/?$/.test(path.split("?")[0]!);
}

/**
 * Reads that Apple Ads sends as POST: every `…/query` endpoint (lists,
 * reports, insights, recommendations, suggestions, change history).
 * Everything else that is not GET changes campaigns.
 */
export function isSearchAdsWrite(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET") return false;
  const pathname = path.split("?")[0]!;
  if (m === "POST" && /\/query\/?$/.test(pathname)) return false;
  return true;
}

function parseBody(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** Apple Ads error envelope: `{ error: { code, message, details: [{ code, message, info: { field } }] } }`. */
function errorInfo(body: unknown): { code?: string; message?: string; entries: SearchAdsErrorEntry[] } {
  const error = rec(rec(body)?.error);
  const details = Array.isArray(error?.details) ? error.details : [];
  const entries: SearchAdsErrorEntry[] = [];
  for (const item of details) {
    const d = rec(item);
    if (!d) continue;
    const field = rec(d.info)?.field;
    entries.push({
      ...(typeof d.code === "string" ? { messageCode: d.code } : {}),
      ...(typeof d.message === "string" ? { message: d.message } : {}),
      ...(typeof field === "string" ? { field } : {}),
    });
  }
  return {
    code: typeof error?.code === "string" ? error.code : undefined,
    message: typeof error?.message === "string" ? error.message : undefined,
    entries,
  };
}

/** Ad accounts in a `/v1/acls` body: `result.acls[]`, each with an `adAccount` object and `roles`. */
export function extractSearchAdsAdAccounts(body: unknown): SearchAdsAdAccount[] {
  const root = rec(body);
  const result = rec(root?.result);
  const acls = result ? result.acls : Array.isArray(root?.data) ? root.data : [];
  if (!Array.isArray(acls)) return [];
  const accounts: SearchAdsAdAccount[] = [];
  for (const item of acls) {
    const row = rec(item);
    if (!row) continue;
    const adAccount = rec(row.adAccount) ?? row;
    const id = adAccount.id ?? adAccount.adAccountId;
    if (id == null) continue;
    accounts.push({
      adAccountId: String(id).trim(),
      ...(typeof adAccount.name === "string" ? { name: adAccount.name } : {}),
      ...(adAccount.orgId != null ? { parentOrgId: String(adAccount.orgId).trim() } : {}),
      ...(Array.isArray(row.roles) ? { roles: row.roles.map(String) } : {}),
    });
  }
  return accounts;
}

/** Minimal Apple Ads client: signs in once per instance and sends raw requests. */
export class SearchAdsClient {
  private token?: string;
  private adAccountId?: string;
  private readonly storedAdAccountId?: string;
  private readonly fetcher: typeof fetch;
  private readonly baseUrl: string;
  private readonly tokenUrl: string;
  private readonly timeoutMs: number;

  constructor(
    readonly credentials: SearchAdsCredentials,
    options: SearchAdsClientOptions = {},
  ) {
    this.adAccountId = options.adAccountId?.trim() || undefined;
    this.storedAdAccountId = searchAdsAccountRef(credentials);
    this.fetcher = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? SEARCH_ADS_BASE_URL).replace(/\/$/, "");
    this.tokenUrl = options.tokenUrl ?? SEARCH_ADS_TOKEN_URL;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  /** OAuth client-credentials sign-in; the token is reused for this client. */
  async accessToken(): Promise<string> {
    if (this.token) return this.token;
    const res = await this.fetcher(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.credentials.clientId,
        client_secret: searchAdsClientSecret(this.credentials),
        scope: SEARCH_ADS_SCOPE,
      }).toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      const reason = [body.error, body.error_description].filter(Boolean).join(": ") || `HTTP ${res.status}`;
      throw new SearchAdsError(
        `Apple Ads sign-in failed: ${reason}. Check the client id, team id, key id and private key.`,
        { status: res.status, code: "SEARCH_ADS_AUTH_ERROR" },
      );
    }
    this.token = body.access_token;
    return this.token;
  }

  /**
   * Send one request. `path` is like `/v1/campaigns/query`. Adds
   * `X-AP-Context: adAccountId=…` except for `/v1/acls` and `/v1/me`.
   * Returns the parsed body; throws SearchAdsError on non-2xx.
   */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const m = method.toUpperCase();
    const p = normalizeSearchAdsPath(path);
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.accessToken()}`,
      accept: "application/json",
    };
    if (!isSearchAdsContextFreePath(p)) headers["x-ap-context"] = `adAccountId=${await this.adAccount()}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetcher(`${this.baseUrl}${p}`, {
      method: m,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const parsed = parseBody(await res.text());
    if (!res.ok) {
      const info = errorInfo(parsed);
      const lines = info.entries.map((e) =>
        [e.message ?? e.messageCode, e.field && `(field: ${e.field})`].filter(Boolean).join(" "),
      );
      const text = [info.message, ...lines].filter(Boolean).join(" — ") || `HTTP ${res.status}`;
      const errors =
        info.entries.length || !info.code ? info.entries : [{ messageCode: info.code, ...(info.message ? { message: info.message } : {}) }];
      throw new SearchAdsError(`Apple Ads ${res.status}: ${text} on ${m} ${p.split("?")[0]}`, {
        status: res.status,
        errors,
        method: m,
        path: p,
        body: parsed,
      });
    }
    return parsed;
  }

  /** Ad accounts the API user reaches (`GET /v1/acls`). */
  async adAccounts(): Promise<SearchAdsAdAccount[]> {
    return extractSearchAdsAdAccounts(await this.request("GET", "/v1/acls"));
  }

  /** @deprecated Use `adAccounts()`. */
  async orgs(): Promise<SearchAdsAdAccount[]> {
    return this.adAccounts();
  }

  /**
   * The ad account for `X-AP-Context`. A configured id (or a v5 org id kept
   * in older configs) is checked against `/v1/acls`: an exact ad account
   * match wins, then the only account under that parent org, then the only
   * account the key reaches; otherwise the configured id is sent as-is.
   * Without a configured id, the key must reach exactly one ad account.
   */
  async adAccount(): Promise<string> {
    if (this.adAccountId) return this.adAccountId;
    const stored = this.storedAdAccountId;
    if (stored) {
      let accounts: SearchAdsAdAccount[];
      try {
        accounts = await this.adAccounts();
      } catch (error) {
        // Sign-in and permission errors surface; anything else (429, 5xx, timeout) falls back to the configured id.
        if (error instanceof SearchAdsError && (error.status === 401 || error.status === 403 || error.code === "SEARCH_ADS_AUTH_ERROR")) {
          throw error;
        }
        return (this.adAccountId = stored);
      }
      const byOrg = accounts.filter((a) => a.parentOrgId === stored);
      const match =
        accounts.find((a) => a.adAccountId === stored) ??
        (byOrg.length === 1 ? byOrg[0] : undefined) ??
        (accounts.length === 1 ? accounts[0] : undefined);
      return (this.adAccountId = match?.adAccountId ?? stored);
    }
    const accounts = await this.adAccounts();
    const ids = [...new Set(accounts.map((a) => a.adAccountId))];
    if (ids.length === 1) return (this.adAccountId = ids[0]!);
    if (ids.length === 0) throw new SearchAdsError("The Search Ads key reaches no ad account.", { code: "SEARCH_ADS_NO_AD_ACCOUNT" });
    throw new SearchAdsError(
      `The Search Ads key reaches ${ids.length} ad accounts: ${accounts
        .map((a) => `${a.adAccountId}${a.name ? ` (${a.name})` : ""}`)
        .join(", ")}. Pick one with --ad-account-id, ASA_AD_ACCOUNT_ID or \`appstore accounts search-ads <account> --ad-account-id …\`.`,
      { code: "SEARCH_ADS_AD_ACCOUNT_REQUIRED" },
    );
  }

  /** @deprecated Use `adAccount()`. */
  async org(): Promise<string> {
    return this.adAccount();
  }
}
