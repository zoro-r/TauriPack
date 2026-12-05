import crypto from 'crypto';
import { withStoredManagedSession, type ManagedSessionState } from '@/services/newApiSessionStore';
import http from 'http';
import https from 'https';
import mongoose from 'mongoose';
import type { IncomingHttpHeaders } from 'http';
import type { ServerResponse } from 'http';
import type { Readable } from 'node:stream';
import type { UserDocument } from '@/models/User';
import BillingTransactionModel from '@/models/BillingTransaction';
import NewApiAccountModel from '@/models/NewApiAccount';
import NewApiRechargeModel from '@/models/NewApiRecharge';
import { rememberDocumentApiKey } from '@/services/documentService';
import { addNewApiModelAliases, getNewApiModelAliases, resolveNewApiModel } from '@/services/newApiModelAliases';
import { withNewApiMultipartAliases } from '@/services/newApiMultipart';

interface NewApiConfig {
  baseUrl: string;
  adminToken: string;
  adminUserId: string;
  consoleUrl: string;
  usernamePrefix: string;
  managedUserSecret: string;
}

interface NewApiRequestOptions {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  bearerToken?: string;
  newApiUser?: string;
  cookie?: string;
  body?: unknown;
}

interface NewApiResponse<T> {
  statusCode: number;
  headers: IncomingHttpHeaders;
  data: T | null;
}

export interface NewApiAccountOverview {
  provisioned: boolean;
  suggestedUsername: string;
  consoleUrl: string;
  account?: {
    newApiUserId: string;
    username: string;
    displayName?: string;
    status: 'provisioned' | 'sync_error';
    lastSyncedAt?: string;
    lastError?: string;
  };
  remoteUser?: {
    id: string;
    username: string;
    displayName?: string;
    statusText?: string;
  };
}

export interface NewApiTokenItem {
  id: string;
  name: string;
  maskedKey: string;
  statusText: string;
  createdAt?: string;
  expiredAt?: string;
  usedQuota: number;
  documentUsedQuota?: number;
}

export interface CreatedNewApiTokenResult {
  token: NewApiTokenItem;
  secret?: string;
}

export interface NewApiChatCompletionInput {
  authorization: string;
  body: unknown;
}

export interface NewApiWalletOverview {
  provisioned: boolean;
  quota?: number;
  usedQuota?: number;
  availableQuota?: number;
  rechargeOptions: Array<{ amount: number; quota: number }>;
  customRechargeMinAmount: number;
  customRechargeMaxAmount: number;
}

export interface NewApiUsageItem { id: string; tokenId: string; model: string; tokenName: string; quota: number; createdAt?: string; }

export interface NewApiQuotaChargeResult {
  quota: number;
  availableQuota: number;
}

interface NewApiRemoteUserSummary {
  id: string;
  username: string;
  displayName?: string;
  status?: number;
}

type ManagedSessionCacheEntry = ManagedSessionState;

const logNewApi = (event: string, payload?: Record<string, unknown>) => {
  console.info(`[newApiService] ${event}`, payload || {});
};

const logNewApiError = (event: string, error: unknown, payload?: Record<string, unknown>) => {
  console.error(`[newApiService] ${event}`, {
    ...(payload || {}),
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined
  });
};

const managedSessionCache = new Map<string, ManagedSessionCacheEntry>();
const managedSessionInflight = new Map<string, Promise<ManagedSessionCacheEntry>>();
// New-API login limits are shared by the backend server IP across all users.
let managedSessionRateLimitUntil = 0;
const DEFAULT_MANAGED_SESSION_CACHE_TTL_MS = 30 * 60 * 1000;
const MIN_MANAGED_SESSION_CACHE_TTL_MS = 60 * 1000;
const MAX_MANAGED_SESSION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MANAGED_SESSION_RATE_LIMIT_COOLDOWN_MS = 30 * 1000;

const getManagedSessionCacheTtlMs = () => {
  const configuredTtl = Number(process.env.NEW_API_MANAGED_SESSION_CACHE_TTL_MS);
  if (!Number.isFinite(configuredTtl)) {
    return DEFAULT_MANAGED_SESSION_CACHE_TTL_MS;
  }
  return Math.min(
    MAX_MANAGED_SESSION_CACHE_TTL_MS,
    Math.max(MIN_MANAGED_SESSION_CACHE_TTL_MS, configuredTtl)
  );
};

const getRequiredEnv = (key: string) => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing env: ${key}`);
  }
  return value;
};

const getConfig = (): NewApiConfig => {
  const baseUrl = getRequiredEnv('NEW_API_BASE_URL').replace(/\/+$/, '');
  return {
    baseUrl,
    adminToken: getRequiredEnv('NEW_API_ADMIN_KEY'),
    adminUserId: getRequiredEnv('NEW_API_ADMIN_USER_ID'),
    consoleUrl: (process.env.NEW_API_CONSOLE_URL || baseUrl).replace(/\/+$/, ''),
    usernamePrefix: (process.env.NEW_API_USER_PREFIX || 'tp').replace(/[^a-zA-Z0-9_]/g, '') || 'tp',
    managedUserSecret: process.env.NEW_API_MANAGED_USER_SECRET || getRequiredEnv('JWT_ACCESS_SECRET')
  };
};

const getRechargeOptions = () => {
  const quotaPerYuan = Number(process.env.NEW_API_QUOTA_PER_YUAN || 0);
  const amounts = String(process.env.NEW_API_RECHARGE_AMOUNTS || '')
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item > 0)
    .filter((item, index, list) => list.indexOf(item) === index)
    .sort((a, b) => a - b);
  if (!Number.isFinite(quotaPerYuan) || quotaPerYuan <= 0 || amounts.length === 0) {
    return [];
  }
  return amounts.map((amount) => ({ amount, quota: Math.round(amount * quotaPerYuan) })).filter((item) => item.quota > 0);
};

const getCustomRechargeRange = () => ({
  min: Number(process.env.NEW_API_RECHARGE_MIN_AMOUNT || 1),
  max: Number(process.env.NEW_API_RECHARGE_MAX_AMOUNT || 10000)
});

const requestNewApi = <T>(options: NewApiRequestOptions): Promise<NewApiResponse<T>> =>
  new Promise((resolve, reject) => {
    const config = getConfig();
    const url = new URL(options.path, `${config.baseUrl}/`);
    const bodyText = options.body === undefined ? '' : JSON.stringify(options.body);
    const startedAt = Date.now();
    logNewApi('request.start', {
      method: options.method,
      path: options.path,
      hasBearerToken: Boolean(options.bearerToken),
      hasCookie: Boolean(options.cookie),
      newApiUser: options.newApiUser || undefined,
      hasBody: options.body !== undefined
    });
    const requestOptions = {
      method: options.method,
      headers: {
        Accept: 'application/json',
        ...(bodyText
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(bodyText)
            }
          : {}),
        ...(options.bearerToken ? { Authorization: `Bearer ${options.bearerToken}` } : {}),
        ...(options.newApiUser ? { 'New-Api-User': options.newApiUser } : {}),
        ...(options.cookie ? { Cookie: options.cookie } : {})
      }
    };

    const handleResponse = (res: http.IncomingMessage) => {
      const chunks: Uint8Array[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(new Uint8Array(chunk)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        let parsed: T | null = null;
        if (raw) {
          try {
            parsed = JSON.parse(raw) as T;
          } catch {
            logNewApi('request.invalidJson', {
              method: options.method,
              path: options.path,
              statusCode: res.statusCode || 0,
              durationMs: Date.now() - startedAt
            });
            reject(new Error(`new-api returned invalid JSON: ${raw.slice(0, 300)}`));
            return;
          }
        }
        logNewApi('request.finish', {
          method: options.method,
          path: options.path,
          statusCode: res.statusCode || 0,
          durationMs: Date.now() - startedAt,
          errorMessage:
            (res.statusCode || 0) >= 400 ? extractErrorMessage(parsed, 'new-api request failed') : undefined
        });
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          data: parsed
        });
      });
    };

    const req =
      url.protocol === 'https:'
        ? https.request(url, requestOptions as any, handleResponse)
        : http.request(url, requestOptions, handleResponse);

    req.setTimeout(30_000, () => req.destroy(new Error('New-API 请求超时')));
    req.on('error', (error) => {
      logNewApiError('request.error', error, {
        method: options.method,
        path: options.path,
        durationMs: Date.now() - startedAt
      });
      reject(error);
    });
    if (bodyText) {
      req.write(bodyText);
    }
    req.end();
  });

const unwrapResponseData = <T>(value: any): T => {
  if (value && typeof value === 'object' && 'data' in value) {
    return value.data as T;
  }
  return value as T;
};

const extractErrorMessage = (payload: any, fallback: string) => {
  if (payload && typeof payload === 'object') {
    const candidate = payload.message || payload.error;
    if (candidate && typeof candidate === 'object') {
      return String(candidate.message || candidate.detail || fallback);
    }
    return String(candidate || fallback);
  }
  return fallback;
};

const assertNewApiSuccess = <T>(response: NewApiResponse<T>, fallback: string) => {
  if (response.statusCode >= 400) {
    throw new Error(extractErrorMessage(response.data, fallback));
  }
  const payload = response.data as any;
  if (
    payload &&
    typeof payload === 'object' &&
    (
      (typeof payload.success === 'boolean' && payload.success === false) ||
      (typeof payload.code === 'number' && payload.code !== 200 && payload.code !== 0)
    )
  ) {
    throw new Error(extractErrorMessage(payload, fallback));
  }
  return unwrapResponseData<any>(payload);
};

const NEW_API_MANAGED_USERNAME_MAX_LENGTH = 12;
const NEW_API_MANAGED_PASSWORD_MAX_LENGTH = 12;
const NEW_API_MAX_KEYS_PER_USER = 5;

const buildManagedUsername = (userId: string) => {
  const { usernamePrefix } = getConfig();
  const safePrefix = usernamePrefix.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2) || 'tp';
  const suffix = crypto
    .createHash('sha256')
    .update(`new-api-username:${userId}`)
    .digest('hex')
    .slice(0, NEW_API_MANAGED_USERNAME_MAX_LENGTH - safePrefix.length);
  return `${safePrefix}${suffix}`.slice(0, NEW_API_MANAGED_USERNAME_MAX_LENGTH);
};

const buildManagedPassword = (userId: string) => {
  const { managedUserSecret } = getConfig();
  const digest = crypto
    .createHmac('sha256', managedUserSecret)
    .update(`new-api:${userId}`)
    .digest('hex')
    .slice(0, NEW_API_MANAGED_PASSWORD_MAX_LENGTH - 4);
  return `${digest}Aa1!`;
};

const buildManagedDisplayName = (user: Pick<UserDocument, '_id' | 'nickname'>) =>
  (user.nickname || `用户${String(user._id).slice(-6)}`).slice(0, 32);

const toIsoTime = (value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) {
      return toIsoTime(asNum);
    }
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return undefined;
};

const toExpirationTime = (value: unknown) => {
  if (typeof value === 'number' && value <= 0) {
    return undefined;
  }
  if (typeof value === 'string' && Number(value) <= 0) {
    return undefined;
  }
  return toIsoTime(value);
};

const maskTokenValue = (value?: string) => {
  if (!value) {
    return '--';
  }
  if (value.length <= 10) {
    return `sk-${value.slice(0, 2)}****${value.slice(-2)}`;
  }
  return `sk-${value.slice(0, 6)}****${value.slice(-4)}`;
};

const withApiKeyPrefix = (value: string) => (value.startsWith('sk-') ? value : `sk-${value}`);

const statusTextOfToken = (value: any) => {
  if (value?.status === 2 || value?.enabled === false || value?.is_enabled === false) {
    return '已禁用';
  }
  if (value?.expired === true) {
    return '已过期';
  }
  return '可用';
};

const normalizeTokenItem = (value: any): NewApiTokenItem => {
  const rawSecret =
    typeof value?.key === 'string'
      ? value.key
      : typeof value?.token === 'string'
        ? value.token
        : typeof value?.value === 'string'
          ? value.value
          : undefined;
  return {
    id: String(value?.id || value?._id || value?.token_id || ''),
    name: String(value?.name || value?.display_name || '未命名密钥'),
    maskedKey:
      typeof value?.masked_key === 'string'
        ? withApiKeyPrefix(value.masked_key)
        : typeof value?.key_preview === 'string'
          ? withApiKeyPrefix(value.key_preview)
          : maskTokenValue(rawSecret),
    statusText: statusTextOfToken(value),
    createdAt: toIsoTime(value?.created_at ?? value?.createdAt ?? value?.created_time),
    expiredAt: toExpirationTime(value?.expired_at ?? value?.expiredAt ?? value?.expired_time),
    usedQuota: Number(value?.used_quota ?? value?.usedQuota ?? 0)
  };
};

const isAlreadyExistsError = (message: string) =>
  ['already exists', 'already existed', 'duplicate', '已存在'].some((item) =>
    message.toLowerCase().includes(item.toLowerCase())
  );

const requestNewApiAsAdmin = <T>(options: Omit<NewApiRequestOptions, 'bearerToken' | 'newApiUser'>) => {
  const config = getConfig();
  return requestNewApi<T>({
    ...options,
    bearerToken: config.adminToken,
    newApiUser: config.adminUserId
  });
};

const toCookieHeader = (setCookie: string[] | undefined) =>
  (setCookie || [])
    .map((value) => value.split(';', 1)[0])
    .filter(Boolean)
    .join('; ');

const managedSessionScope = (userId: string, remoteUserId: string) =>
  JSON.stringify([getConfig().baseUrl, userId, remoteUserId]);

const assertManagedSessionNotLimited = () => {
  if (managedSessionRateLimitUntil > Date.now()) {
    const seconds = Math.ceil((managedSessionRateLimitUntil - Date.now()) / 1000);
    throw new Error(`API 账户登录暂时受限，请在 ${seconds} 秒后重试`);
  }
};

const checkManagedSessionRateLimit = (response: NewApiResponse<any>) => {
  if (response.statusCode !== 429) return;
  const retryAfter = String(response.headers['retry-after'] || '');
  const seconds = Number(retryAfter);
  const retryAt = retryAfter.trim() && Number.isFinite(seconds)
    ? Date.now() + seconds * 1000
    : Date.parse(retryAfter);
  managedSessionRateLimitUntil = Math.max(
    managedSessionRateLimitUntil,
    Number.isFinite(retryAt) && retryAt > Date.now()
      ? retryAt : Date.now() + MANAGED_SESSION_RATE_LIMIT_COOLDOWN_MS
  );
  assertManagedSessionNotLimited();
};

const managedSessionFromResponse = (
  response: NewApiResponse<any>, remoteUserId: string, previous?: ManagedSessionState
): ManagedSessionState => {
  checkManagedSessionRateLimit(response);
  const payload = assertNewApiSuccess(response, '获取 API 托管会话失败');
  if (payload?.user?.id !== undefined && String(payload.user.id) !== remoteUserId) {
    throw new Error('API 托管会话用户不匹配');
  }
  const bearerToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
  const cookie = toCookieHeader(response.headers['set-cookie']);
  const refreshCookie = cookie.split('; ').find((item) => item.startsWith('new_api_refresh=')) || previous?.refreshCookie;
  const sessionId = typeof payload?.session?.sid === 'string' ? payload.session.sid : previous?.sessionId;
  if (previous?.sessionId && sessionId !== previous.sessionId) throw new Error('API 刷新会话不匹配');
  if (previous && !bearerToken) throw new Error('API 刷新未返回访问令牌');
  if (!bearerToken && !cookie) throw new Error('new-api 登录成功但未返回访问令牌或会话 Cookie');
  const tokenExpires = Number(payload?.access_expires_at);
  const tokenExpiresAtMs = tokenExpires > 1e12 ? tokenExpires : tokenExpires * 1000;
  const sessionExpires = Number(payload?.session?.expires_at);
  return {
    cookie: bearerToken ? '' : cookie,
    bearerToken: bearerToken || undefined,
    refreshCookie,
    sessionId,
    sessionExpiresAt: sessionExpires > 0
      ? (sessionExpires > 1e12 ? sessionExpires : sessionExpires * 1000) : previous?.sessionExpiresAt,
    expiresAt: bearerToken && Number.isFinite(tokenExpiresAtMs) && tokenExpiresAtMs > 0
      ? Math.min(Date.now() + getManagedSessionCacheTtlMs(), tokenExpiresAtMs - 5000)
      : Date.now() + getManagedSessionCacheTtlMs()
  };
};

const loginManagedUserSession = async (
  userId: string, remoteUserId: string, rejectedSession?: ManagedSessionState
) => {
  const scope = managedSessionScope(userId, remoteUserId);
  const usable = (session?: ManagedSessionState): boolean => Boolean(
    session && session.expiresAt > Date.now() && (!rejectedSession ||
      session.bearerToken !== rejectedSession.bearerToken || session.cookie !== rejectedSession.cookie)
  );
  const cached = managedSessionCache.get(scope);
  if (cached && usable(cached)) return cached;
  const inflight = managedSessionInflight.get(scope);
  if (inflight) return inflight;

  const promise = withStoredManagedSession(scope, getConfig().managedUserSecret, async (store) => {
    if (store.session && usable(store.session)) {
      managedSessionCache.set(scope, store.session);
      return store.session;
    }
    const previous = store.session;
    if (previous?.refreshCookie && (!previous.sessionExpiresAt || previous.sessionExpiresAt > Date.now())) {
      assertManagedSessionNotLimited();
      const response = await requestNewApi<any>({
        method: 'POST', path: '/api/user/auth/refresh', cookie: previous.refreshCookie
      });
      checkManagedSessionRateLimit(response);
      if (response.statusCode !== 401 && response.statusCode !== 403) {
        // Network errors, conflicts and server errors must not create another login session.
        const session = managedSessionFromResponse(response, remoteUserId, previous);
        await store.save(session);
        managedSessionCache.set(scope, session);
        logNewApi('managedSession.refreshed', { userId, remoteUserId });
        return session;
      }
      await store.save(undefined);
    }
    assertManagedSessionNotLimited();
    const response = await requestNewApi<any>({
      method: 'POST', path: '/api/user/login',
      body: { username: buildManagedUsername(userId), password: buildManagedPassword(userId) }
    });
    checkManagedSessionRateLimit(response);
    if (response.data?.code === 'AUTH_SESSION_LIMIT') {
      throw new Error('API 账户遗留登录会话已达上限，请联系管理员清理');
    }
    const session = managedSessionFromResponse(response, remoteUserId);
    await store.save(session);
    managedSessionCache.set(scope, session);
    logNewApi('managedSession.created', { userId, remoteUserId });
    return session;
  });
  managedSessionInflight.set(scope, promise);
  try {
    return await promise;
  } finally {
    if (managedSessionInflight.get(scope) === promise) managedSessionInflight.delete(scope);
  }
};

const requestNewApiInUserContext = async <T>(
  userId: string,
  remoteUserId: string,
  options: Omit<NewApiRequestOptions, 'bearerToken' | 'newApiUser' | 'cookie'>
) => {
  const session = await loginManagedUserSession(userId, remoteUserId);
  const send = (value: ManagedSessionState) => requestNewApi<T>({
    ...options, newApiUser: remoteUserId, cookie: value.cookie, bearerToken: value.bearerToken
  });
  const response = await send(session);
  if (response.statusCode !== 401) return response;
  const refreshedSession = await loginManagedUserSession(userId, remoteUserId, session);
  const retryResponse = await send(refreshedSession);
  if (retryResponse.statusCode === 401) {
    const scope = managedSessionScope(userId, remoteUserId);
    if (managedSessionCache.get(scope) === refreshedSession) managedSessionCache.delete(scope);
    await withStoredManagedSession(scope, getConfig().managedUserSecret, async (store) => {
      if (store.session?.bearerToken === refreshedSession.bearerToken && store.session?.cookie === refreshedSession.cookie) {
        await store.save({ ...store.session!, expiresAt: 0 });
      }
    });
  }
  return retryResponse;
};

const getNewApiSelf = async (userId: string, remoteUserId: string) => {
  const response = await requestNewApiInUserContext<any>(userId, remoteUserId, {
    method: 'GET',
    path: '/api/user/self'
  });
  return assertNewApiSuccess<any>(response, '获取 API 账户余额失败');
};

const normalizeRemoteUserSummary = (value: any): NewApiRemoteUserSummary => ({
  id: String(value?.id || value?._id || value?.user_id || ''),
  username: String(value?.username || value?.name || ''),
  displayName:
    typeof value?.display_name === 'string'
      ? value.display_name
      : typeof value?.displayName === 'string'
        ? value.displayName
        : undefined,
  status: typeof value?.status === 'number' ? value.status : undefined
});

const fetchRemoteUserByUsernameAsAdmin = async (username: string): Promise<NewApiRemoteUserSummary> => {
  logNewApi('fetchRemoteUserByUsername.start', { username });
  const response = await requestNewApiAsAdmin<any>({
    method: 'GET',
    path: `/api/user/search?keyword=${encodeURIComponent(username)}&p=1&page_size=20`
  });
  const payload = assertNewApiSuccess<any>(response, '搜索 new-api 用户失败');
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.items)
      ? payload.items
      : Array.isArray(payload?.data?.items)
        ? payload.data.items
        : [];
  const matched = items
    .map(normalizeRemoteUserSummary)
    .find((item: NewApiRemoteUserSummary) => item.username === username || item.id === username);

  if (!matched?.id) {
    throw new Error(`new-api 用户不存在: ${username}`);
  }

  logNewApi('fetchRemoteUserByUsername.success', {
    username,
    remoteUserId: matched.id
  });
  return matched;
};

const fetchRemoteUserByIdAsAdmin = async (remoteUserId: string): Promise<NewApiRemoteUserSummary> => {
  const response = await requestNewApiAsAdmin<any>({
    method: 'GET',
    path: `/api/user/${encodeURIComponent(remoteUserId)}`
  });
  const payload = assertNewApiSuccess<any>(response, '获取 new-api 用户信息失败');
  return normalizeRemoteUserSummary(payload);
};

const resolveRemoteUser = async (input: { userId: string; username?: string; remoteUserId?: string }) => {
  if (input.remoteUserId) {
    try {
      const remoteUser = await fetchRemoteUserByIdAsAdmin(input.remoteUserId);
      if (remoteUser.id) {
        return remoteUser;
      }
    } catch (error) {
      logNewApiError('resolveRemoteUser.byIdFailed', error, input);
    }
  }

  const username = input.username || buildManagedUsername(input.userId);
  return fetchRemoteUserByUsernameAsAdmin(username);
};

const syncAccountRecord = async (userId: string, remoteUser: any) => {
  const remoteId = String(remoteUser?.id || remoteUser?._id || remoteUser?.user_id || '');
  const username = String(remoteUser?.username || remoteUser?.name || buildManagedUsername(userId));
  const displayName =
    typeof remoteUser?.display_name === 'string'
      ? remoteUser.display_name
      : typeof remoteUser?.displayName === 'string'
        ? remoteUser.displayName
        : undefined;

  return NewApiAccountModel.findOneAndUpdate(
    { userId },
    {
      $set: {
        newApiUserId: remoteId || username,
        username,
        displayName,
        status: 'provisioned',
        lastSyncedAt: new Date(),
        lastError: undefined
      }
    },
    { upsert: true, new: true }
  );
};

const normalizeOverview = (input: {
  userId: string;
  remoteUser?: any;
  lastError?: string;
  status?: 'provisioned' | 'sync_error';
}) => {
  const config = getConfig();
  return NewApiAccountModel.findOne({ userId: input.userId }).lean().then((account) => ({
    provisioned: Boolean(account),
    suggestedUsername: buildManagedUsername(input.userId),
    consoleUrl: config.consoleUrl,
    ...(account
      ? {
          account: {
            newApiUserId: account.newApiUserId,
            username: account.username,
            displayName: account.displayName,
            status: input.status || account.status,
            lastSyncedAt: account.lastSyncedAt?.toISOString(),
            lastError: input.lastError || account.lastError
          }
        }
      : {}),
    ...(input.remoteUser
      ? {
          remoteUser: {
            id: String(
              input.remoteUser.id || input.remoteUser._id || input.remoteUser.user_id || account?.newApiUserId || ''
            ),
            username: String(input.remoteUser.username || input.remoteUser.name || account?.username || ''),
            displayName:
              input.remoteUser.display_name || input.remoteUser.displayName || account?.displayName,
            statusText:
              typeof input.remoteUser.status === 'number'
                ? input.remoteUser.status === 1
                  ? '正常'
                  : '禁用'
                : undefined
          }
        }
      : {})
  }));
};

const ensureProvisionedAccount = async (userId: string) => {
  const account = await NewApiAccountModel.findOne({ userId }).lean();
  if (!account) {
    throw new Error('当前尚未开通 API 账户');
  }
  return account;
};

export const getNewApiAccountOverview = async (userId: string): Promise<NewApiAccountOverview> => {
  logNewApi('getOverview.start', { userId });
  const account = await NewApiAccountModel.findOne({ userId }).lean();
  if (!account) {
    logNewApi('getOverview.notProvisioned', { userId });
    return {
      provisioned: false,
      suggestedUsername: buildManagedUsername(userId),
      consoleUrl: getConfig().consoleUrl
    };
  }

  try {
    const remoteUser = await resolveRemoteUser({
      userId,
      username: account.username,
      remoteUserId: account.newApiUserId
    });
    await syncAccountRecord(userId, remoteUser);
    logNewApi('getOverview.success', {
      userId,
      remoteUserId: remoteUser.id,
      username: remoteUser.username || account.username || ''
    });
    return normalizeOverview({ userId, remoteUser, status: 'provisioned' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'new-api 同步失败';
    logNewApiError('getOverview.failed', error, { userId });
    await NewApiAccountModel.updateOne(
      { userId },
      { $set: { status: 'sync_error', lastError: message, lastSyncedAt: new Date() } }
    );
    return normalizeOverview({ userId, lastError: message, status: 'sync_error' });
  }
};

export const provisionNewApiAccount = async (
  user: Pick<UserDocument, '_id' | 'nickname'>
): Promise<NewApiAccountOverview> => {
  const userId = String(user._id);
  const username = buildManagedUsername(userId);
  const displayName = buildManagedDisplayName(user);
  logNewApi('provision.start', {
    userId,
    username,
    displayName
  });

  try {
    const password = buildManagedPassword(userId);
    const createResponse = await requestNewApiAsAdmin({
      method: 'POST',
      path: '/api/user/',
      body: {
        username,
        password,
        display_name: displayName
      }
    });
    assertNewApiSuccess(createResponse, '创建 new-api 用户失败');
    logNewApi('provision.createUser.success', {
      userId,
      username
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '创建 new-api 用户失败';
    if (!isAlreadyExistsError(message)) {
      logNewApiError('provision.createUser.failed', error, {
        userId,
        username,
        displayName
      });
      throw error;
    }
    logNewApi('provision.createUser.exists', {
      userId,
      username,
      message
    });
  }

  const remoteUser = await resolveRemoteUser({ userId, username });
  await syncAccountRecord(userId, remoteUser);
  logNewApi('provision.success', {
    userId,
    remoteUserId: remoteUser.id,
    username: remoteUser.username || username
  });
  return normalizeOverview({ userId, remoteUser, status: 'provisioned' });
};

export const getNewApiWallet = async (userId: string): Promise<NewApiWalletOverview> => {
  const account = await NewApiAccountModel.findOne({ userId }).lean();
  const rechargeOptions = getRechargeOptions();
  if (!account) {
    const range = getCustomRechargeRange();
    return { provisioned: false, rechargeOptions, customRechargeMinAmount: range.min, customRechargeMaxAmount: range.max };
  }
  const remoteUser = await resolveRemoteUser({
    userId,
    username: account.username,
    remoteUserId: account.newApiUserId
  });
  const self = await getNewApiSelf(userId, remoteUser.id);
  // New-API quota is the remaining balance; used_quota is historical usage.
  const remainingQuota = Number(self?.quota ?? 0);
  const usedQuota = Number(self?.used_quota ?? self?.usedQuota ?? 0);
  return {
    provisioned: true,
    quota: remainingQuota + usedQuota,
    usedQuota,
    availableQuota: Math.max(0, remainingQuota),
    rechargeOptions,
    customRechargeMinAmount: getCustomRechargeRange().min,
    customRechargeMaxAmount: getCustomRechargeRange().max
  };
};

export const chargeNewApiQuota = async (input: { userId: string; quota: number }): Promise<NewApiQuotaChargeResult> => {
  const quota = Math.floor(Number(input.quota));
  if (!Number.isFinite(quota) || quota <= 0) throw new Error('扣除额度必须大于 0');

  const account = await ensureProvisionedAccount(input.userId);
  const remoteUser = await resolveRemoteUser({ userId: input.userId, remoteUserId: account.newApiUserId });
  const self = await getNewApiSelf(input.userId, remoteUser.id);
  const availableQuota = Math.max(0, Number(self?.quota ?? 0));
  if (availableQuota < quota) throw new Error(`New-API 余额不足，本次解析需 ${quota} 额度`);

  const response = await requestNewApiAsAdmin({
    method: 'POST',
    path: '/api/user/manage',
    body: { id: Number(remoteUser.id), action: 'add_quota', mode: 'subtract', value: quota }
  });
  assertNewApiSuccess(response, '扣除 New-API 额度失败');
  logNewApi('document.quotaCharge.success', { userId: input.userId, remoteUserId: remoteUser.id, quota });
  return { quota, availableQuota: availableQuota - quota };
};

export const createNewApiRechargeOrder = async (userId: string, amount: number) => {
  const quotaPerYuan = Number(process.env.NEW_API_QUOTA_PER_YUAN || 0);
  const range = getCustomRechargeRange();
  const option = getRechargeOptions().find((item) => item.amount === amount) ||
    (Number.isFinite(quotaPerYuan) && quotaPerYuan > 0 && amount >= range.min && amount <= range.max
      ? { amount, quota: Math.round(amount * quotaPerYuan) }
      : undefined);
  if (!option) throw new Error(`充值金额需在 ¥${range.min} - ¥${range.max} 之间`);
  const account = await ensureProvisionedAccount(userId);
  return { amount: option.amount, quota: option.quota, remoteUserId: account.newApiUserId };
};

export const listNewApiUsage = async (userId: string): Promise<NewApiUsageItem[]> => {
  const account = await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId, remoteUserId: account.newApiUserId });
  const response = await requestNewApiInUserContext<any>(userId, remoteUser.id, { method: 'GET', path: '/api/log/self?p=1&page_size=50' });
  const payload = assertNewApiSuccess<any>(response, '获取消费明细失败');
  const items = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : [];
  return items
    .filter((item: any) => Number(item.quota || 0) > 0)
    .map((item: any) => ({ id: String(item.id || ''), tokenId: String(item.token_id || ''), model: String(item.model_name || '--'), tokenName: String(item.token_name || '--'), quota: Number(item.quota || 0), createdAt: toIsoTime(item.created_at) }));
};

export const listNewApiModels = async (userId: string): Promise<string[]> => {
  const account = await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId, remoteUserId: account.newApiUserId });
  const response = await requestNewApiInUserContext<any>(userId, remoteUser.id, { method: 'GET', path: '/api/user/models' });
  const payload = assertNewApiSuccess<any>(response, '获取可用模型失败');
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const models: string[] = items.map((item: any) => typeof item === 'string' ? item : String(item?.id || item?.model || '')).filter(Boolean);
  return addNewApiModelAliases(models, await getNewApiModelAliases(), (model) => model, (_, alias) => alias);
};

export const listNewApiEnabledModels = async (): Promise<string[]> => {
  const response = await requestNewApiAsAdmin<unknown>({ method: 'GET', path: '/api/channel/models_enabled' });
  const payload = assertNewApiSuccess<unknown>(response, '获取上游启用模型失败');
  if (!Array.isArray(payload) || payload.some((entry) => typeof entry !== 'string' || !entry)) {
    throw new Error('上游启用模型列表格式无效');
  }
  return [...new Set<string>(payload)].sort();
};

export const creditNewApiRecharge = async (input: {
  orderId: string;
  userId: string;
  quota: number;
  remoteUserId: string;
}) => {
  if (!Number.isSafeInteger(input.quota) || input.quota <= 0 || !/^[1-9]\d*$/.test(input.remoteUserId)) {
    throw new Error('充值订单额度或远端用户信息无效');
  }
  let recharge = await NewApiRechargeModel.findOne({ orderId: input.orderId });
  if (!recharge) {
    try {
      recharge = await NewApiRechargeModel.create({
        orderId: input.orderId,
        userId: input.userId,
        remoteUserId: input.remoteUserId,
        quota: input.quota,
        status: 'pending'
      });
    } catch {
      recharge = await NewApiRechargeModel.findOne({ orderId: input.orderId });
    }
  }
  if (!recharge) {
    throw new Error('创建充值入账记录失败');
  }
  if (recharge.status === 'credited') {
    logNewApi('wallet.credit.idempotent', { orderId: input.orderId, userId: input.userId, quota: recharge.quota });
    return recharge;
  }

  if (recharge.status === 'crediting' || (recharge.status === 'failed' && !recharge.retrySafe)) {
    throw new Error('充值入账处理中或结果待核对，请管理员核对远端充值记录，勿重复补发');
  }

  const lockedRecharge = await NewApiRechargeModel.findOneAndUpdate(
    { _id: recharge._id, $or: [{ status: 'pending' }, { status: 'failed', retrySafe: true }] },
    { $set: { status: 'crediting', retrySafe: false }, $unset: { error: 1 } },
    { new: true }
  );
  if (!lockedRecharge) {
    throw new Error('充值正在处理中');
  }
  recharge = lockedRecharge;
  let creditRequestStarted = false;
  try {
    const remoteUser = await resolveRemoteUser({ userId: String(recharge.userId), remoteUserId: recharge.remoteUserId });
    creditRequestStarted = true;
    const response = await requestNewApiAsAdmin({
      method: 'POST',
      path: '/api/user/manage',
      body: { id: Number(remoteUser.id), action: 'add_quota', mode: 'add', value: recharge.quota }
    });
    assertNewApiSuccess(response, 'API 账户充值失败');
    if ((response.data as any)?.success !== true) {
      throw new Error('New-API 未明确确认充值成功，请核对远端充值记录');
    }
    recharge.status = 'credited';
    recharge.creditedAt = new Date();
    recharge.error = undefined;
    await recharge.save();
    logNewApi('wallet.credit.success', { orderId: input.orderId, userId: input.userId, quota: recharge.quota });
    return recharge;
  } catch (error) {
    // Once the quota request starts, a lost response or local save failure is ambiguous.
    // Keep the lock until an administrator verifies the remote transaction.
    recharge.status = creditRequestStarted ? 'crediting' : 'failed';
    recharge.retrySafe = !creditRequestStarted;
    recharge.error = error instanceof Error ? error.message : String(error);
    await recharge.save();
    logNewApiError('wallet.credit.failed', error, { orderId: input.orderId, userId: input.userId, quota: recharge.quota });
    throw error;
  }
};

export type RechargeReconciliation = 'credited' | 'not_credited';

/**
 * Reconciles an interrupted recharge only after an administrator has checked
 * the remote New-API recharge transaction records. This must not be inferred automatically because
 * the remote quota update may have succeeded before this service stopped.
 */
export const reconcileNewApiRecharge = async (input: {
  orderId: string;
  resolution: RechargeReconciliation;
}) => {
  const recharge = await NewApiRechargeModel.findOne({ orderId: input.orderId });
  if (!recharge) {
    throw new Error('未找到充值入账记录');
  }
  if (recharge.status !== 'crediting' && recharge.status !== 'failed') {
    throw new Error(`当前充值入账状态为 ${recharge.status}，无需人工核对`);
  }

  if (recharge.status === 'crediting' && Date.now() - recharge.updatedAt.getTime() < 10 * 60 * 1000) {
    throw new Error('充值请求可能仍在执行，请等待 10 分钟后核对');
  }
  const reconciled = await NewApiRechargeModel.findOneAndUpdate(
    { _id: recharge._id, status: recharge.status, updatedAt: recharge.updatedAt },
    input.resolution === 'credited'
      ? { $set: { status: 'credited', creditedAt: new Date(), retrySafe: false }, $unset: { error: 1 } }
      : { $set: { status: 'failed', retrySafe: true, error: '管理员核对远端充值记录后确认未入账，允许重新执行' } },
    { new: true }
  );
  if (!reconciled) throw new Error('入账状态已变化，请刷新后重新核对');
  logNewApi('wallet.credit.reconciled', { orderId: input.orderId, resolution: input.resolution });
  return reconciled;
};

export const listNewApiKeys = async (userId: string): Promise<NewApiTokenItem[]> => {
  logNewApi('listKeys.start', { userId });
  await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId });
  const response = await requestNewApiInUserContext<any>(userId, remoteUser.id, {
    method: 'GET',
    path: '/api/token/'
  });
  const payload = assertNewApiSuccess<any>(response, '获取 new-api 密钥列表失败');
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.items)
      ? payload.items
      : Array.isArray(payload?.data)
      ? payload.data
        : [];
  logNewApi('listKeys.success', {
    userId,
    count: list.length
  });
  const tokens: NewApiTokenItem[] = list.map(normalizeTokenItem).filter((item: NewApiTokenItem) => item.id);
  const documentUsage = await BillingTransactionModel.aggregate<{ _id: string; quota: number }>([
    {
      $match: {
        userId: new mongoose.Types.ObjectId(userId),
        businessType: 'document_parse',
        currency: 'new_api_quota',
        direction: 'debit',
        status: 'succeeded',
        apiKeyId: { $exists: true, $ne: '' }
      }
    },
    { $group: { _id: '$apiKeyId', quota: { $sum: '$amount' } } }
  ]);
  const documentQuotaByKeyId = new Map(documentUsage.map((item: { _id: string; quota: number }) => [String(item._id), Number(item.quota || 0)]));
  return tokens.map((item: NewApiTokenItem) => {
    const documentUsedQuota = documentQuotaByKeyId.get(item.id) || 0;
    return { ...item, documentUsedQuota };
  });
};

export const createNewApiKey = async (
  userId: string,
  input: {
    name?: string;
    expiresInSeconds?: number;
    unlimitedQuota?: boolean;
    remainQuota?: number;
    allowIps?: string;
    modelLimitsEnabled?: boolean;
    modelLimits?: string;
    crossGroupRetry?: boolean;
  }
): Promise<CreatedNewApiTokenResult> => {
  logNewApi('createKey.start', {
    userId,
    name: String(input.name || '').trim() || undefined
  });
  const existingKeys = await listNewApiKeys(userId);
  if (existingKeys.length >= NEW_API_MAX_KEYS_PER_USER) {
    throw new Error(`每个账户最多创建 ${NEW_API_MAX_KEYS_PER_USER} 个 API 密钥`);
  }
  await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId });
  const remoteSelf = await getNewApiSelf(userId, remoteUser.id);
  const group = typeof remoteSelf?.group === 'string' && remoteSelf.group.trim() ? remoteSelf.group.trim() : 'default';
  const unlimitedQuota = input.unlimitedQuota !== false;
  const expiresInSeconds = Number(input.expiresInSeconds || 0);
  const remainQuota = Math.floor(Number(input.remainQuota || 0));
  const aliases = await getNewApiModelAliases();
  const modelLimits = String(input.modelLimits || '').trim().split(',')
    .map((model) => aliases.get(model.trim()) ?? model).join(',');
  if (!unlimitedQuota && (!Number.isFinite(remainQuota) || remainQuota <= 0)) {
    throw new Error('请填写大于 0 的密钥额度');
  }
  const response = await requestNewApiInUserContext<any>(userId, remoteUser.id, {
    method: 'POST',
    path: '/api/token/',
    body: {
      name: String(input.name || '').trim() || `默认密钥 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      expired_time: Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? Math.floor(Date.now() / 1000) + expiresInSeconds : -1,
      remain_quota: unlimitedQuota ? 0 : remainQuota,
      unlimited_quota: unlimitedQuota,
      model_limits_enabled: input.modelLimitsEnabled === true,
      model_limits: modelLimits,
      allow_ips: String(input.allowIps || '').trim(),
      group,
      cross_group_retry: input.crossGroupRetry === true
    }
  });
  const payload = assertNewApiSuccess<any>(response, '创建 new-api 密钥失败');
  let token = normalizeTokenItem(payload);
  if (!token.id) {
    const existingKeyIds = new Set(existingKeys.map((item) => item.id));
    const listResponse = await requestNewApiInUserContext<any>(userId, remoteUser.id, {
      method: 'GET',
      path: '/api/token/'
    });
    const listPayload = assertNewApiSuccess<any>(listResponse, '获取新建 API 密钥失败');
    const items = Array.isArray(listPayload)
      ? listPayload
      : Array.isArray(listPayload?.items)
        ? listPayload.items
        : Array.isArray(listPayload?.data)
          ? listPayload.data
          : [];
    const created = items.map(normalizeTokenItem).find((item: NewApiTokenItem) => item.id && !existingKeyIds.has(item.id));
    if (!created) {
      throw new Error('密钥已创建，但无法识别新密钥');
    }
    token = created;
  }
  const secret = (await getNewApiKeySecret(userId, token.id)).secret;
  await rememberDocumentApiKey({ userId, keyId: token.id, secret, name: token.name });
  logNewApi('createKey.success', {
    userId,
    tokenId: token.id,
    tokenName: token.name,
    hasSecret: true
  });
  return {
    token,
    secret
  };
};

export const deleteNewApiKey = async (userId: string, keyId: string) => {
  logNewApi('deleteKey.start', {
    userId,
    keyId
  });
  await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId });
  const response = await requestNewApiInUserContext(userId, remoteUser.id, {
    method: 'DELETE',
    path: `/api/token/${encodeURIComponent(keyId)}`
  });
  assertNewApiSuccess(response, '删除 new-api 密钥失败');
  logNewApi('deleteKey.success', {
    userId,
    keyId
  });
  return { id: keyId };
};

export const getNewApiKeySecret = async (userId: string, keyId: string) => {
  if (!keyId) {
    throw new Error('密钥 ID 不可为空');
  }
  await ensureProvisionedAccount(userId);
  const remoteUser = await resolveRemoteUser({ userId });
  const response = await requestNewApiInUserContext<any>(userId, remoteUser.id, {
    method: 'POST',
    path: `/api/token/${encodeURIComponent(keyId)}/key`
  });
  const payload = assertNewApiSuccess<any>(response, '获取完整 API 密钥失败');
  const secret =
    typeof payload === 'string'
      ? payload
      : typeof payload?.key === 'string'
        ? payload.key
        : typeof payload?.token === 'string'
          ? payload.token
          : typeof payload?.value === 'string'
            ? payload.value
            : '';
  if (!secret) {
    throw new Error('服务未返回完整 API 密钥');
  }
  logNewApi('getKeySecret.success', { userId, keyId });
  const normalizedSecret = secret.startsWith('sk-') ? secret : `sk-${secret}`;
  await rememberDocumentApiKey({ userId, keyId, secret: normalizedSecret });
  return { secret: normalizedSecret };
};

export const relayNewApiChatCompletion = async (input: NewApiChatCompletionInput) => {
  const authorization = String(input.authorization || '').trim();
  const token = authorization.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    throw new Error('Authorization Bearer API Key 不可为空');
  }
  const response = await requestNewApi<any>({
    method: 'POST',
    path: '/v1/chat/completions',
    bearerToken: token,
    body: resolveNewApiModel(input.body, await getNewApiModelAliases())
  });
  if (response.statusCode >= 400) {
    throw new Error(extractErrorMessage(response.data, '模型请求失败'));
  }
  return response.data;
};

interface NewApiOpenAiProxyInput {
  method: 'GET' | 'POST';
  path: string;
  authorization: string;
  body?: unknown;
  rawBody?: Readable;
  contentType?: string;
  contentLength?: string;
}

export const proxyNewApiOpenAiRequest = async (input: NewApiOpenAiProxyInput, output: ServerResponse) => {
  const token = String(input.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    throw new Error('Authorization Bearer API Key 不可为空');
  }
  const aliases = await getNewApiModelAliases();
  const url = new URL(input.path, `${getConfig().baseUrl}/`);
  const { rawBody, contentType } = input;
  if (aliases.size && input.path === '/v1/images/edits' && rawBody && contentType && /^multipart\/form-data\b/i.test(contentType)) {
    await withNewApiMultipartAliases(rawBody, contentType, aliases, (multipart) =>
      forwardNewApiOpenAiRequest({ ...input, ...multipart }, output, url, token, aliases)
    );
    return;
  }
  await forwardNewApiOpenAiRequest(input, output, url, token, aliases);
};

const forwardNewApiOpenAiRequest = async (
  input: NewApiOpenAiProxyInput,
  output: ServerResponse,
  url: URL,
  token: string,
  aliases: ReadonlyMap<string, string>
) => {
  const bodyText = input.rawBody || input.body === undefined ? '' : JSON.stringify(resolveNewApiModel(input.body, aliases));
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      if (output.headersSent || output.destroyed) {
        output.destroy();
        resolve();
      } else {
        reject(error);
      }
    };
    const requestOptions = {
      method: input.method,
      headers: {
        Accept: 'application/json, text/event-stream',
        ...(input.rawBody
          ? {
              ...(input.contentType ? { 'Content-Type': input.contentType } : {}),
              ...(input.contentLength ? { 'Content-Length': input.contentLength } : {})
            }
          : bodyText ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText) } : {}),
        Authorization: `Bearer ${token}`
      }
    };
    const handleResponse = async (response: http.IncomingMessage) => {
      const status = response.statusCode || 502;
      if (input.path === '/v1/models' && aliases.size && status === 200 &&
          response.headers['content-type']?.includes('application/json') && !response.headers['content-encoding']) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of response) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const expanded = expandOpenAiModelList(bytes, aliases);
        if (expanded) {
          const headers: http.OutgoingHttpHeaders = { ...response.headers, 'content-length': Buffer.byteLength(expanded) };
          delete headers['transfer-encoding'];
          delete headers.etag;
          delete headers['content-md5'];
          output.writeHead(status, headers);
          output.end(expanded);
        } else {
          output.writeHead(status, response.headers);
          output.end(bytes);
        }
        resolve();
        return;
      }
      output.writeHead(status, response.headers);
      response.pipe(output);
      response.on('end', resolve);
      response.on('error', onError);
    };
    const onResponse = (response: http.IncomingMessage) => handleResponse(response).catch(onError);
    const proxyRequest = url.protocol === 'https:' ? https.request(url, requestOptions, onResponse) : http.request(url, requestOptions, onResponse);
    proxyRequest.on('error', onError);
    output.once('close', () => {
      if (!output.writableFinished) proxyRequest.destroy();
      resolve();
    });
    if (input.rawBody) {
      input.rawBody.on('error', (error) => proxyRequest.destroy(error));
      input.rawBody.pipe(proxyRequest);
    } else {
      if (bodyText) proxyRequest.write(bodyText);
      proxyRequest.end();
    }
  });
};

const expandOpenAiModelList = (bytes: Buffer, aliases: ReadonlyMap<string, string>): string | undefined => {
  let list: { data?: Array<{ id?: string }> } | null;
  try {
    list = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(list?.data)) return undefined;
  const data = addNewApiModelAliases(list.data, aliases, (entry) => entry?.id, (entry, id) => ({ ...entry, id }));
  if (data !== list.data) return JSON.stringify({ ...list, data });
};
