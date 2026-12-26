import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type NavBenchTaskId =
  | "T1-deep-bug"
  | "T2-cochange-feature"
  | "T3-cross-module"
  | "T4-scoped-subagent";

export interface NavBenchTargetLocation {
  file: string;
  symbol: string;
  line: number;
  endLine: number;
}

export interface NavBenchVerifyResult {
  passed: boolean;
  details: string;
}

export interface NavBenchTask {
  id: NavBenchTaskId;
  title: string;
  prompt: string;
  targetFiles: readonly string[];
  targetSymbols: readonly string[];
  targetLocations: readonly NavBenchTargetLocation[];
  verify(repoDir: string): Promise<NavBenchVerifyResult>;
}

export interface NavBenchLargeFileInfo {
  path: string;
  lines: number;
}

export interface NavBenchRepoInfo {
  rootDir: string;
  fileCount: number;
  sourceFileCount: number;
  largeFiles: NavBenchLargeFileInfo[];
  commits: number;
}

// ---------------------------------------------------------------------------
// Synthetic Repository Source Files (pure ESM TypeScript, erasable syntax)
// ---------------------------------------------------------------------------

const PACKAGE_JSON = `{
  "name": "acme-billing-core",
  "version": "1.4.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "bun test"
  }
}
`;

const TSCONFIG_JSON = `{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "allowImportingTsExtensions": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
`;

const README_MD = `# Acme Billing Core

Self-contained billing, authentication, job scheduling, and HTTP routing library.

## Structure

- \`src/utils/\` — errors, logging, currency math, hashing, time helpers
- \`src/storage/\` — in-memory KV store, audit log, and domain repositories
- \`src/auth/\` — token codec, permissions, API keys, password policy, session guard
- \`src/billing/\` — tax rules, proration, discounts, summary formatting, invoice engine
- \`src/scheduler/\` — retry backoff, cron expressions, job queue, dead-letter, cron planner
- \`src/api/\` — rate limiter, HTTP types, middleware, route handlers, API router

## Tests

\`\`\`bash
bun test
\`\`\`
`;

// --- src/utils/ ---

const UTILS_ERRORS = `export class AppError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super("VALIDATION_ERROR", message, 400);
    this.name = "ValidationError";
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id: string) {
    super("NOT_FOUND", \`\${resource} not found: \${id}\`, 404);
    this.name = "NotFoundError";
  }
}

export class AuthError extends AppError {
  constructor(message = "Unauthorized") {
    super("AUTH_ERROR", message, 401);
    this.name = "AuthError";
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super("FORBIDDEN", message, 403);
    this.name = "ForbiddenError";
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super("CONFLICT", message, 409);
    this.name = "ConflictError";
  }
}

export class RateLimitError extends AppError {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super("RATE_LIMITED", message, 429);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function toErrorPayload(err: unknown): { code: string; message: string; status: number } {
  if (err instanceof AppError) {
    return { code: err.code, message: err.message, status: err.status };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: "INTERNAL_ERROR", message, status: 500 };
}
`;

const UTILS_LOGGER = `export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  level: LogLevel;
  scope: string;
  message: string;
  ts: number;
  meta?: Record<string, unknown>;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class StructuredLogger {
  readonly scope: string;
  readonly minLevel: LogLevel;
  private readonly sink: LogEntry[];

  constructor(scope: string, minLevel: LogLevel = "info", sink: LogEntry[] = []) {
    this.scope = scope;
    this.minLevel = minLevel;
    this.sink = sink;
  }

  log(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
    this.sink.push({
      level,
      scope: this.scope,
      message,
      ts: Date.now(),
      ...(meta ? { meta } : {}),
    });
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.log("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.log("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.log("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.log("error", message, meta);
  }

  entries(): readonly LogEntry[] {
    return this.sink;
  }

  clear(): void {
    this.sink.length = 0;
  }
}

export function createLogger(scope: string, minLevel: LogLevel = "info"): StructuredLogger {
  return new StructuredLogger(scope, minLevel);
}
`;

const UTILS_CURRENCY = `import { ValidationError } from "./errors.ts";

export type CurrencyCode = "USD" | "EUR" | "GBP" | "JPY";

export interface Money {
  cents: number;
  currency: CurrencyCode;
}

const CURRENCY_SYMBOLS: Record<CurrencyCode, string> = {
  USD: "$",
  EUR: "EUR ",
  GBP: "GBP ",
  JPY: "JPY ",
};

const FX_TO_USD: Record<CurrencyCode, number> = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.27,
  JPY: 0.0066,
};

export function assertValidCurrency(code: string): CurrencyCode {
  if (code === "USD" || code === "EUR" || code === "GBP" || code === "JPY") {
    return code;
  }
  throw new ValidationError(\`Unsupported currency: \${code}\`);
}

export function roundCents(value: number): number {
  if (!Number.isFinite(value)) {
    throw new ValidationError("Amount must be a finite number");
  }
  return Math.round(value);
}

export function money(cents: number, currency: CurrencyCode = "USD"): Money {
  return { cents: roundCents(cents), currency };
}

export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new ValidationError(\`Currency mismatch: \${a.currency} vs \${b.currency}\`);
  }
  return { cents: a.cents + b.cents, currency: a.currency };
}

export function multiplyMoney(a: Money, factor: number): Money {
  return { cents: roundCents(a.cents * factor), currency: a.currency };
}

export function allocateCents(totalCents: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const weightSum = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  if (weightSum === 0) {
    return weights.map(() => 0);
  }
  const exact = weights.map((w) => (totalCents * Math.max(0, w)) / weightSum);
  const floored = exact.map((v) => Math.floor(v));
  let remainder = totalCents - floored.reduce((acc, v) => acc + v, 0);
  const ranked = exact
    .map((v, index) => ({ index, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
    const target = ranked[i]!;
    floored[target.index] = floored[target.index]! + 1;
    remainder -= 1;
  }
  return floored;
}

export function convertCurrency(amount: Money, target: CurrencyCode): Money {
  if (amount.currency === target) return { ...amount };
  const usd = amount.cents * FX_TO_USD[amount.currency];
  return { cents: roundCents(usd / FX_TO_USD[target]), currency: target };
}

export function formatMoney(amount: Money): string {
  const sign = amount.cents < 0 ? "-" : "";
  const abs = Math.abs(roundCents(amount.cents));
  const major = Math.floor(abs / 100);
  const minor = String(abs % 100).padStart(2, "0");
  return \`\${sign}\${CURRENCY_SYMBOLS[amount.currency]}\${major}.\${minor}\`;
}

export function parseCents(raw: string): number {
  const cleaned = raw.replace(/[^0-9.-]/g, "");
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(\`Invalid money string: \${raw}\`);
  }
  return roundCents(parsed * 100);
}
`;

const UTILS_CRYPTO = `let idCounter = 0;

export function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function hmacSignature(secret: string, payload: string): string {
  const inner = fnv1aHash(\`\${secret}:\${payload}\`);
  return fnv1aHash(\`\${inner}:\${secret}\`);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function nextId(prefix: string): string {
  idCounter += 1;
  return \`\${prefix}_\${String(idCounter).padStart(6, "0")}\`;
}

export function resetIdCounter(): void {
  idCounter = 0;
}
`;

const UTILS_TIME = `export interface Clock {
  nowMs(): number;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
};

export function createFixedClock(initialMs: number): Clock & { advance(ms: number): number } {
  let current = initialMs;
  return {
    nowMs: () => current,
    advance: (ms: number) => {
      current += ms;
      return current;
    },
  };
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function addDays(timestampMs: number, days: number): number {
  return timestampMs + days * 86_400_000;
}

export function addMonths(timestampMs: number, months: number): number {
  const d = new Date(timestampMs);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

export function daysBetween(startMs: number, endMs: number): number {
  return Math.max(0, Math.round((endMs - startMs) / 86_400_000));
}

export function toIsoDate(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}
`;

// --- src/storage/ ---

const STORAGE_KV = `export interface KvEntry<T> {
  key: string;
  value: T;
  updatedAtMs: number;
  expiresAtMs?: number;
}

export class InMemoryKvStore<T = unknown> {
  private readonly data = new Map<string, KvEntry<T>>();

  get(key: string, nowMs = Date.now()): T | undefined {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
      this.data.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, nowMs = Date.now(), ttlMs?: number): void {
    this.data.set(key, {
      key,
      value,
      updatedAtMs: nowMs,
      ...(ttlMs !== undefined ? { expiresAtMs: nowMs + ttlMs } : {}),
    });
  }

  has(key: string, nowMs = Date.now()): boolean {
    return this.get(key, nowMs) !== undefined;
  }

  delete(key: string): boolean {
    return this.data.delete(key);
  }

  keys(prefix = "", nowMs = Date.now()): string[] {
    const out: string[] = [];
    for (const [key, entry] of this.data.entries()) {
      if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
        this.data.delete(key);
        continue;
      }
      if (!prefix || key.startsWith(prefix)) {
        out.push(key);
      }
    }
    return out.sort();
  }

  values(prefix = "", nowMs = Date.now()): T[] {
    const out: T[] = [];
    for (const key of this.keys(prefix, nowMs)) {
      const value = this.data.get(key)?.value;
      if (value !== undefined) out.push(value);
    }
    return out;
  }

  size(nowMs = Date.now()): number {
    return this.keys("", nowMs).length;
  }

  clear(): void {
    this.data.clear();
  }
}
`;

const STORAGE_AUDIT = `import { nextId } from "../utils/crypto-hash.ts";

export interface AuditEvent {
  id: string;
  actorId: string;
  action: string;
  resource: string;
  resourceId: string;
  tsMs: number;
  metadata?: Record<string, unknown>;
}

export class AuditLogStore {
  private readonly events: AuditEvent[] = [];

  record(input: Omit<AuditEvent, "id">): AuditEvent {
    const event: AuditEvent = { id: nextId("aud"), ...input };
    this.events.push(event);
    return event;
  }

  listByResource(resource: string, resourceId: string): AuditEvent[] {
    return this.events.filter((e) => e.resource === resource && e.resourceId === resourceId);
  }

  listByActor(actorId: string): AuditEvent[] {
    return this.events.filter((e) => e.actorId === actorId);
  }

  recent(limit = 50): AuditEvent[] {
    return this.events.slice(-Math.max(1, limit));
  }

  count(): number {
    return this.events.length;
  }
}
`;

const STORAGE_INVOICE_REPO = `import { NotFoundError } from "../utils/errors.ts";
import { InMemoryKvStore } from "./kv-store.ts";

export interface StoredInvoiceRecord {
  id: string;
  customerId: string;
  status: string;
  totalCents: number;
  creditedCents: number;
  currency: string;
  cadence: string;
  updatedAtMs: number;
}

export class InvoiceRepository {
  private readonly store = new InMemoryKvStore<StoredInvoiceRecord>();

  save(record: StoredInvoiceRecord): StoredInvoiceRecord {
    const copy: StoredInvoiceRecord = { ...record };
    this.store.set(\`inv:\${record.id}\`, copy, record.updatedAtMs);
    return copy;
  }

  findById(id: string): StoredInvoiceRecord | undefined {
    const found = this.store.get(\`inv:\${id}\`);
    return found ? { ...found } : undefined;
  }

  requireById(id: string): StoredInvoiceRecord {
    const found = this.findById(id);
    if (!found) throw new NotFoundError("Invoice", id);
    return found;
  }

  listByCustomer(customerId: string): StoredInvoiceRecord[] {
    return this.store
      .values("inv:")
      .filter((r) => r.customerId === customerId)
      .map((r) => ({ ...r }));
  }

  listAll(): StoredInvoiceRecord[] {
    return this.store.values("inv:").map((r) => ({ ...r }));
  }

  remove(id: string): boolean {
    return this.store.delete(\`inv:\${id}\`);
  }
}
`;

const STORAGE_JOB_REPO = `import { NotFoundError } from "../utils/errors.ts";
import { InMemoryKvStore } from "./kv-store.ts";

export interface StoredJobRecord {
  id: string;
  name: string;
  cron: string;
  attempts: number;
  lastAttemptMs: number;
  nextRunAtMs: number;
  enabled: boolean;
}

export class JobRepository {
  private readonly store = new InMemoryKvStore<StoredJobRecord>();

  upsert(job: StoredJobRecord): StoredJobRecord {
    const copy: StoredJobRecord = { ...job };
    this.store.set(\`job:\${job.id}\`, copy, job.lastAttemptMs);
    return copy;
  }

  findById(id: string): StoredJobRecord | undefined {
    const found = this.store.get(\`job:\${id}\`);
    return found ? { ...found } : undefined;
  }

  requireById(id: string): StoredJobRecord {
    const found = this.findById(id);
    if (!found) throw new NotFoundError("Job", id);
    return found;
  }

  listEnabled(): StoredJobRecord[] {
    return this.store
      .values("job:")
      .filter((job) => job.enabled)
      .map((job) => ({ ...job }));
  }

  listAll(): StoredJobRecord[] {
    return this.store.values("job:").map((job) => ({ ...job }));
  }

  delete(id: string): boolean {
    return this.store.delete(\`job:\${id}\`);
  }
}
`;

const STORAGE_USER_REPO = `import { InMemoryKvStore } from "./kv-store.ts";

export interface UserRecord {
  id: string;
  email: string;
  role: "admin" | "billing" | "operator" | "viewer";
  passwordHash: string;
  active: boolean;
}

export class UserRepository {
  private readonly byId = new InMemoryKvStore<UserRecord>();
  private readonly byEmail = new InMemoryKvStore<string>();

  save(user: UserRecord): UserRecord {
    const copy: UserRecord = { ...user };
    this.byId.set(user.id, copy);
    this.byEmail.set(user.email.toLowerCase(), user.id);
    return copy;
  }

  findById(id: string): UserRecord | undefined {
    const user = this.byId.get(id);
    return user ? { ...user } : undefined;
  }

  findByEmail(email: string): UserRecord | undefined {
    const id = this.byEmail.get(email.toLowerCase());
    return id ? this.findById(id) : undefined;
  }

  listActive(): UserRecord[] {
    return this.byId
      .values()
      .filter((u) => u.active)
      .map((u) => ({ ...u }));
  }
}
`;

// --- src/auth/ ---

const AUTH_TOKEN_CODEC = `import { constantTimeEqual, hmacSignature } from "../utils/crypto-hash.ts";
import { AuthError } from "../utils/errors.ts";

export interface TokenPayload {
  sub: string;
  role: string;
  expMs: number;
  tenantId?: string;
}

export function encodePayload(payload: TokenPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePayload(encoded: string): TokenPayload {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as TokenPayload;
    if (!parsed.sub || !parsed.role || typeof parsed.expMs !== "number") {
      throw new AuthError("Malformed token payload");
    }
    return parsed;
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError("Invalid token encoding");
  }
}

export function signToken(payload: TokenPayload, secret: string): string {
  const body = encodePayload(payload);
  const sig = hmacSignature(secret, body);
  return \`\${body}.\${sig}\`;
}

export function verifyToken(token: string, secret: string, nowMs = Date.now()): TokenPayload {
  const parts = token.split(".");
  if (parts.length !== 2) throw new AuthError("Invalid token format");
  const [body, sig] = parts;
  if (!body || !sig) throw new AuthError("Invalid token segments");
  const expected = hmacSignature(secret, body);
  if (!constantTimeEqual(sig, expected)) {
    throw new AuthError("Invalid token signature");
  }
  const payload = decodePayload(body);
  if (payload.expMs <= nowMs) {
    throw new AuthError("Token expired");
  }
  return payload;
}
`;

const AUTH_PERMISSIONS = `import { ForbiddenError } from "../utils/errors.ts";

export type Role = "admin" | "billing" | "operator" | "viewer";

export type Permission =
  | "invoice:read"
  | "invoice:write"
  | "invoice:credit"
  | "job:read"
  | "job:write"
  | "audit:read";

const ROLE_GRANTS: Record<Role, readonly Permission[]> = {
  admin: ["invoice:read", "invoice:write", "invoice:credit", "job:read", "job:write", "audit:read"],
  billing: ["invoice:read", "invoice:write", "invoice:credit", "audit:read"],
  operator: ["job:read", "job:write", "invoice:read"],
  viewer: ["invoice:read", "job:read"],
};

export function rolePermissions(role: Role): readonly Permission[] {
  return ROLE_GRANTS[role] ?? [];
}

export function hasPermission(role: string, permission: Permission): boolean {
  const grants = ROLE_GRANTS[role as Role];
  return grants ? grants.includes(permission) : false;
}

export function assertPermission(role: string, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw new ForbiddenError(\`Role '\${role}' lacks permission '\${permission}'\`);
  }
}
`;

const AUTH_PASSWORD = `import { constantTimeEqual, fnv1aHash } from "../utils/crypto-hash.ts";
import { ValidationError } from "../utils/errors.ts";

export interface PasswordValidation {
  valid: boolean;
  reasons: string[];
}

export function validatePassword(password: string): PasswordValidation {
  const reasons: string[] = [];
  if (password.length < 10) reasons.push("must be at least 10 characters");
  if (!/[A-Z]/.test(password)) reasons.push("must include an uppercase letter");
  if (!/[a-z]/.test(password)) reasons.push("must include a lowercase letter");
  if (!/[0-9]/.test(password)) reasons.push("must include a digit");
  return { valid: reasons.length === 0, reasons };
}

export function hashPasswordRecord(password: string, salt: string): string {
  const check = validatePassword(password);
  if (!check.valid) {
    throw new ValidationError(\`Weak password: \${check.reasons.join(", ")}\`);
  }
  return \`\${salt}$\${fnv1aHash(\`\${salt}:\${password}\`)}\`;
}

export function verifyPasswordRecord(password: string, stored: string): boolean {
  const sep = stored.indexOf("$");
  if (sep <= 0) return false;
  const salt = stored.slice(0, sep);
  const digest = stored.slice(sep + 1);
  return constantTimeEqual(digest, fnv1aHash(\`\${salt}:\${password}\`));
}
`;

const AUTH_API_KEY = `import { nextId, hmacSignature } from "../utils/crypto-hash.ts";

export interface ApiKeyRecord {
  id: string;
  prefix: string;
  ownerId: string;
  role: string;
  digest: string;
  expiresAtMs?: number;
}

export function createApiKey(ownerId: string, role: string, secret: string, expiresAtMs?: number): {
  rawKey: string;
  record: ApiKeyRecord;
} {
  const id = nextId("key");
  const prefix = \`ak_\${id.slice(-6)}\`;
  const rawKey = \`\${prefix}.\${hmacSignature(secret, \`\${ownerId}:\${id}\`)}\`;
  return {
    rawKey,
    record: {
      id,
      prefix,
      ownerId,
      role,
      digest: hmacSignature(secret, rawKey),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    },
  };
}

export function parseApiKeyPrefix(rawKey: string): string | undefined {
  const sep = rawKey.indexOf(".");
  if (sep <= 0) return undefined;
  return rawKey.slice(0, sep);
}

export function isApiKeyExpired(record: ApiKeyRecord, nowMs = Date.now()): boolean {
  return record.expiresAtMs !== undefined && record.expiresAtMs <= nowMs;
}
`;

const AUTH_SESSION_GUARD = `import { AuthError } from "../utils/errors.ts";
import { UserRepository } from "../storage/user-repo.ts";
import { assertPermission, type Permission } from "./permissions.ts";
import { verifyToken, type TokenPayload } from "./token-codec.ts";

export interface AuthContext {
  userId: string;
  role: string;
  tenantId?: string;
}

export function extractBearerToken(headerValue: string | undefined): string | undefined {
  if (!headerValue) return undefined;
  const match = /^Bearer\\s+([^\\s]+)$/i.exec(headerValue.trim());
  return match?.[1];
}

export class SessionGuard {
  private readonly secret: string;
  private readonly users: UserRepository;

  constructor(secret: string, users: UserRepository) {
    this.secret = secret;
    this.users = users;
  }

  authenticateHeader(authHeader: string | undefined, nowMs = Date.now()): AuthContext {
    const token = extractBearerToken(authHeader);
    if (!token) throw new AuthError("Missing bearer token");
    const payload: TokenPayload = verifyToken(token, this.secret, nowMs);
    const user = this.users.findById(payload.sub);
    if (!user || !user.active) {
      throw new AuthError("User account is inactive");
    }
    return {
      userId: user.id,
      role: user.role,
      ...(payload.tenantId ? { tenantId: payload.tenantId } : {}),
    };
  }

  authorize(authHeader: string | undefined, permission: Permission, nowMs = Date.now()): AuthContext {
    const ctx = this.authenticateHeader(authHeader, nowMs);
    assertPermission(ctx.role, permission);
    return ctx;
  }
}
`;

// --- src/billing/ ---

const BILLING_TAX_RULES_V1 = `import { roundCents } from "../utils/currency.ts";
import { ValidationError } from "../utils/errors.ts";

export type TaxRegion = "US-CA" | "US-NY" | "US-OR" | "EU-DE" | "UK" | "JP";

export type BillingCadence = "monthly" | "annual";

export interface CadenceRule {
  cadence: BillingCadence;
  months: number;
  discountBps: number;
}

export const TAX_RATES: Record<TaxRegion, number> = {
  "US-CA": 0.0825,
  "US-NY": 0.08875,
  "US-OR": 0,
  "EU-DE": 0.19,
  UK: 0.2,
  JP: 0.1,
};

export const CADENCE_RULES: Record<BillingCadence, CadenceRule> = {
  monthly: { cadence: "monthly", months: 1, discountBps: 0 },
  annual: { cadence: "annual", months: 12, discountBps: 1500 },
};

export function isValidCadence(value: string): value is BillingCadence {
  return Object.hasOwn(CADENCE_RULES, value);
}

export function getCadenceRule(cadence: BillingCadence): CadenceRule {
  const rule = CADENCE_RULES[cadence];
  if (!rule) {
    throw new ValidationError(\`Unsupported billing cadence: \${cadence}\`);
  }
  return rule;
}

export function getCadenceMonths(cadence: BillingCadence): number {
  return getCadenceRule(cadence).months;
}

export function getCadenceDiscountRate(cadence: BillingCadence): number {
  return getCadenceRule(cadence).discountBps / 10_000;
}

export function applyCadenceDiscount(amountCents: number, cadence: BillingCadence): number {
  const rate = getCadenceDiscountRate(cadence);
  return roundCents(amountCents * (1 - rate));
}

export function getTaxRate(region: TaxRegion): number {
  const rate = TAX_RATES[region];
  if (rate === undefined) {
    throw new ValidationError(\`Unknown tax region: \${region}\`);
  }
  return rate;
}

export function computeTaxCents(taxableCents: number, region: TaxRegion, taxExempt = false): number {
  if (taxExempt || taxableCents <= 0) return 0;
  return roundCents(taxableCents * getTaxRate(region));
}
`;

const BILLING_DISCOUNT_LEDGER = `import { roundCents } from "../utils/currency.ts";
import { ValidationError } from "../utils/errors.ts";

export interface Coupon {
  code: string;
  kind: "percent" | "fixed";
  value: number;
  maxDiscountCents?: number;
  minSubtotalCents?: number;
}

export interface AppliedDiscount {
  code: string;
  discountCents: number;
}

export function validateCoupon(coupon: Coupon): void {
  if (!coupon.code.trim()) throw new ValidationError("Coupon code is required");
  if (coupon.value <= 0) throw new ValidationError("Coupon value must be positive");
  if (coupon.kind === "percent" && coupon.value > 100) {
    throw new ValidationError("Percent coupon cannot exceed 100");
  }
}

export function computeCouponDiscount(subtotalCents: number, coupon: Coupon): AppliedDiscount {
  validateCoupon(coupon);
  if (subtotalCents <= 0) return { code: coupon.code, discountCents: 0 };
  if (coupon.minSubtotalCents !== undefined && subtotalCents < coupon.minSubtotalCents) {
    return { code: coupon.code, discountCents: 0 };
  }
  let raw =
    coupon.kind === "percent"
      ? roundCents(subtotalCents * (coupon.value / 100))
      : roundCents(coupon.value);
  if (coupon.maxDiscountCents !== undefined) {
    raw = Math.min(raw, roundCents(coupon.maxDiscountCents));
  }
  return { code: coupon.code, discountCents: Math.min(raw, subtotalCents) };
}

export function applyCouponStack(subtotalCents: number, coupons: readonly Coupon[]): {
  applied: AppliedDiscount[];
  totalDiscountCents: number;
} {
  let remaining = Math.max(0, subtotalCents);
  const applied: AppliedDiscount[] = [];
  for (const coupon of coupons) {
    const result = computeCouponDiscount(remaining, coupon);
    if (result.discountCents > 0) {
      applied.push(result);
      remaining -= result.discountCents;
    }
  }
  return { applied, totalDiscountCents: Math.max(0, subtotalCents - remaining) };
}
`;

const BILLING_PRORATION = `import { roundCents } from "../utils/currency.ts";
import { ValidationError } from "../utils/errors.ts";
import { clamp, daysBetween } from "../utils/time.ts";

export interface ProrationWindow {
  periodStartMs: number;
  periodEndMs: number;
  changeAtMs: number;
}

export function computeProrationRatio(window: ProrationWindow): number {
  const totalDays = daysBetween(window.periodStartMs, window.periodEndMs);
  if (totalDays <= 0) {
    throw new ValidationError("Proration period must span at least one day");
  }
  const remainingDays = daysBetween(window.changeAtMs, window.periodEndMs);
  return clamp(remainingDays / totalDays, 0, 1);
}

export function prorateAmount(amountCents: number, ratio: number): number {
  return roundCents(amountCents * clamp(ratio, 0, 1));
}

export function computePlanSwitchDelta(
  oldMonthlyCents: number,
  newMonthlyCents: number,
  window: ProrationWindow,
): { unusedCreditCents: number; newChargeCents: number; netDeltaCents: number; ratio: number } {
  const ratio = computeProrationRatio(window);
  const unusedCreditCents = prorateAmount(oldMonthlyCents, ratio);
  const newChargeCents = prorateAmount(newMonthlyCents, ratio);
  return {
    unusedCreditCents,
    newChargeCents,
    netDeltaCents: newChargeCents - unusedCreditCents,
    ratio,
  };
}
`;

const BILLING_SUMMARY_FORMAT = `import { formatMoney, type CurrencyCode } from "../utils/currency.ts";
import { getCadenceRule, type BillingCadence } from "./tax-rules.ts";

export interface BillingSummaryInput {
  invoiceId: string;
  customerId: string;
  cadence: BillingCadence;
  currency: CurrencyCode;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  creditedCents: number;
  status: string;
}

const CADENCE_LABELS: Record<BillingCadence, string> = {
  monthly: "Monthly (1 mo, 0% off)",
  annual: "Annual (12 mo, 15% off)",
};

export function formatCadenceLabel(cadence: BillingCadence): string {
  const label = CADENCE_LABELS[cadence];
  if (label) return label;
  const rule = getCadenceRule(cadence);
  const pct = Math.round(rule.discountBps / 100);
  return \`\${cadence} (\${rule.months} mo, \${pct}% off)\`;
}

export function formatBalanceLine(totalCents: number, creditedCents: number, currency: CurrencyCode): string {
  const net = totalCents - creditedCents;
  return \`Balance Due: \${formatMoney({ cents: net, currency })}\`;
}

export function formatBillingSummary(input: BillingSummaryInput): string {
  const lines = [
    \`Invoice \${input.invoiceId} [\${input.status}]\`,
    \`Customer: \${input.customerId}\`,
    \`Cadence: \${formatCadenceLabel(input.cadence)}\`,
    \`Subtotal: \${formatMoney({ cents: input.subtotalCents, currency: input.currency })}\`,
    \`Discount: -\${formatMoney({ cents: input.discountCents, currency: input.currency })}\`,
    \`Tax: \${formatMoney({ cents: input.taxCents, currency: input.currency })}\`,
    \`Total: \${formatMoney({ cents: input.totalCents, currency: input.currency })}\`,
    \`Credited: \${formatMoney({ cents: input.creditedCents, currency: input.currency })}\`,
    formatBalanceLine(input.totalCents, input.creditedCents, input.currency),
  ];
  return lines.join("\\n");
}

export function formatCompactSummaryRow(input: BillingSummaryInput): string {
  const rule = getCadenceRule(input.cadence);
  const total = formatMoney({ cents: input.totalCents, currency: input.currency });
  return \`\${input.invoiceId} | \${input.cadence}(\${rule.months}m) | \${total} | \${input.status}\`;
}
`;

// Large File 1 (~650 lines): src/billing/invoice-engine.ts
const BILLING_INVOICE_ENGINE = `import {
  addMoney,
  allocateCents,
  convertCurrency,
  formatMoney,
  roundCents,
  type CurrencyCode,
  type Money,
} from "../utils/currency.ts";
import { nextId } from "../utils/crypto-hash.ts";
import { ConflictError, ValidationError } from "../utils/errors.ts";
import { createLogger, type StructuredLogger } from "../utils/logger.ts";
import { addDays, addMonths, clamp, toIsoDate } from "../utils/time.ts";
import { AuditLogStore } from "../storage/audit-log.ts";
import { InvoiceRepository, type StoredInvoiceRecord } from "../storage/invoice-repo.ts";
import {
  applyCouponStack,
  type AppliedDiscount,
  type Coupon,
} from "./discount-ledger.ts";
import { computePlanSwitchDelta, prorateAmount, type ProrationWindow } from "./proration.ts";
import { formatBillingSummary, formatCadenceLabel } from "./summary-format.ts";
import {
  applyCadenceDiscount,
  computeTaxCents,
  getCadenceDiscountRate,
  getCadenceMonths,
  getCadenceRule,
  isValidCadence,
  type BillingCadence,
  type TaxRegion,
} from "./tax-rules.ts";

export type InvoiceStatus =
  | "draft"
  | "open"
  | "paid"
  | "partial_credit"
  | "credited"
  | "void";

export interface InvoiceLineItem {
  sku: string;
  description: string;
  quantity: number;
  unitPriceCents: number;
  taxable?: boolean;
}

export interface Invoice {
  id: string;
  customerId: string;
  currency: CurrencyCode;
  region: TaxRegion;
  cadence: BillingCadence;
  status: InvoiceStatus;
  issuedAtMs: number;
  dueAtMs: number;
  lines: InvoiceLineItem[];
  appliedDiscounts: AppliedDiscount[];
  subtotalCents: number;
  discountCents: number;
  taxableCents: number;
  taxCents: number;
  totalCents: number;
  creditedCents: number;
  creditNotes: CreditNoteRecord[];
  taxExempt: boolean;
  notes?: string;
}

export interface CreditNoteInput {
  reason: string;
  amountCents: number;
  issuedAtMs?: number;
}

export interface CreditNoteOptions {
  prorateRatio?: number;
  actorId?: string;
}

export interface CreditNoteRecord {
  id: string;
  invoiceId: string;
  reason: string;
  requestedCents: number;
  appliedCents: number;
  taxAdjustmentCents: number;
  issuedAtMs: number;
}

export interface CreateInvoiceInput {
  customerId: string;
  currency?: CurrencyCode;
  region: TaxRegion;
  cadence?: BillingCadence;
  lines: readonly InvoiceLineItem[];
  coupons?: readonly Coupon[];
  taxExempt?: boolean;
  issuedAtMs?: number;
  paymentTermsDays?: number;
  notes?: string;
}

export interface SubscriptionScheduleEntry {
  index: number;
  cadence: BillingCadence;
  periodStartMs: number;
  periodEndMs: number;
  periodStartIso: string;
  periodEndIso: string;
  baseCents: number;
  discountedCents: number;
  taxCents: number;
  totalCents: number;
}

export interface InvoiceAgingBucket {
  bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus";
  count: number;
  totalDueCents: number;
}

export interface RevenueBreakdown {
  grossCents: number;
  discountsCents: number;
  creditsCents: number;
  taxCents: number;
  netCents: number;
}

export interface InvoiceDiffReport {
  subtotalDeltaCents: number;
  taxDeltaCents: number;
  totalDeltaCents: number;
  creditedDeltaCents: number;
  statusChanged: boolean;
}

export interface BatchInvoiceResult {
  created: Invoice[];
  failed: Array<{ customerId: string; error: string }>;
}

const DEFAULT_TERMS_DAYS_BY_CADENCE: Record<BillingCadence, number> = {
  monthly: 30,
  annual: 60,
};
const MAX_LINE_ITEMS = 200;

export function getDefaultPaymentTermsDays(cadence: BillingCadence): number {
  return DEFAULT_TERMS_DAYS_BY_CADENCE[cadence] ?? 30;
}

export function isInvoiceOverdue(invoice: Invoice, asOfMs: number): boolean {
  if (invoice.status === "paid" || invoice.status === "credited" || invoice.status === "void") {
    return false;
  }
  return asOfMs > invoice.dueAtMs && invoice.totalCents > invoice.creditedCents;
}

export function estimateInvoiceDiscountShare(invoice: Invoice): number {
  if (invoice.subtotalCents <= 0) return 0;
  return Number((invoice.discountCents / invoice.subtotalCents).toFixed(4));
}

export function hasAppliedCreditNotes(invoice: Invoice): boolean {
  return invoice.creditNotes.length > 0 || invoice.creditedCents > 0;
}

export function getRemainingCreditableCents(invoice: Invoice): number {
  if (invoice.status === "void") return 0;
  return Math.max(0, invoice.totalCents - invoice.creditedCents);
}

export function sumCreditAdjustments(invoice: Invoice): { appliedCents: number; taxAdjustmentCents: number } {
  let appliedCents = 0;
  let taxAdjustmentCents = 0;
  for (const note of invoice.creditNotes) {
    appliedCents += note.appliedCents;
    taxAdjustmentCents += note.taxAdjustmentCents;
  }
  return { appliedCents, taxAdjustmentCents };
}

export function normalizeLineItem(item: InvoiceLineItem): InvoiceLineItem {
  if (!item.sku.trim()) {
    throw new ValidationError("Line item SKU is required");
  }
  if (!item.description.trim()) {
    throw new ValidationError(\`Line item description is required for \${item.sku}\`);
  }
  if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
    throw new ValidationError(\`Invalid quantity for \${item.sku}: \${item.quantity}\`);
  }
  if (!Number.isFinite(item.unitPriceCents) || item.unitPriceCents < 0) {
    throw new ValidationError(\`Invalid unitPriceCents for \${item.sku}: \${item.unitPriceCents}\`);
  }
  return {
    sku: item.sku.trim(),
    description: item.description.trim(),
    quantity: item.quantity,
    unitPriceCents: roundCents(item.unitPriceCents),
    taxable: item.taxable ?? true,
  };
}

export function computeLineTotalCents(item: InvoiceLineItem): number {
  return roundCents(item.quantity * item.unitPriceCents);
}

export function computeSubtotalCents(lines: readonly InvoiceLineItem[]): number {
  return lines.reduce((sum, item) => sum + computeLineTotalCents(item), 0);
}

export function computeTaxableSubtotalCents(lines: readonly InvoiceLineItem[]): number {
  return lines
    .filter((item) => item.taxable !== false)
    .reduce((sum, item) => sum + computeLineTotalCents(item), 0);
}

export function validateInvoiceLines(lines: readonly InvoiceLineItem[]): InvoiceLineItem[] {
  if (lines.length === 0) {
    throw new ValidationError("Invoice must contain at least one line item");
  }
  if (lines.length > MAX_LINE_ITEMS) {
    throw new ValidationError(\`Invoice exceeds max line items (\${MAX_LINE_ITEMS})\`);
  }
  return lines.map(normalizeLineItem);
}

export function assertValidCadence(cadence: string): BillingCadence {
  if (!isValidCadence(cadence)) {
    throw new ValidationError(\`Unsupported billing cadence: \${cadence}\`);
  }
  return cadence;
}

export function calculateSubscriptionTotal(
  monthlyBaseCents: number,
  cadence: BillingCadence,
  region: TaxRegion,
  taxExempt = false,
): {
  cadence: BillingCadence;
  months: number;
  discountRate: number;
  undiscountedCents: number;
  discountedCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
} {
  if (!Number.isFinite(monthlyBaseCents) || monthlyBaseCents < 0) {
    throw new ValidationError("monthlyBaseCents must be a non-negative finite number");
  }
  const rule = getCadenceRule(cadence);
  const undiscountedCents = roundCents(monthlyBaseCents * rule.months);
  const discountedCents = applyCadenceDiscount(undiscountedCents, cadence);
  const discountCents = undiscountedCents - discountedCents;
  const taxCents = computeTaxCents(discountedCents, region, taxExempt);
  return {
    cadence,
    months: rule.months,
    discountRate: getCadenceDiscountRate(cadence),
    undiscountedCents,
    discountedCents,
    discountCents,
    taxCents,
    totalCents: discountedCents + taxCents,
  };
}

export function computeRecurringSchedule(
  monthlyBaseCents: number,
  cadence: BillingCadence,
  region: TaxRegion,
  startMs: number,
  periods: number,
  taxExempt = false,
): SubscriptionScheduleEntry[] {
  if (periods <= 0) {
    throw new ValidationError("periods must be positive");
  }
  const months = getCadenceMonths(cadence);
  const pricing = calculateSubscriptionTotal(monthlyBaseCents, cadence, region, taxExempt);
  const entries: SubscriptionScheduleEntry[] = [];
  let cursorMs = startMs;
  for (let i = 0; i < periods; i += 1) {
    const endMs = addMonths(cursorMs, months);
    entries.push({
      index: i,
      cadence,
      periodStartMs: cursorMs,
      periodEndMs: endMs,
      periodStartIso: toIsoDate(cursorMs),
      periodEndIso: toIsoDate(endMs),
      baseCents: pricing.undiscountedCents,
      discountedCents: pricing.discountedCents,
      taxCents: pricing.taxCents,
      totalCents: pricing.totalCents,
    });
    cursorMs = endMs;
  }
  return entries;
}

export function createInvoice(input: CreateInvoiceInput): Invoice {
  if (!input.customerId.trim()) {
    throw new ValidationError("customerId is required");
  }
  const cadence = assertValidCadence(input.cadence ?? "monthly");
  const lines = validateInvoiceLines(input.lines);
  const currency: CurrencyCode = input.currency ?? "USD";
  const issuedAtMs = input.issuedAtMs ?? Date.now();
  const termsDays = input.paymentTermsDays ?? getDefaultPaymentTermsDays(cadence);
  const dueAtMs = addDays(issuedAtMs, Math.max(0, termsDays));
  const rawSubtotalCents = computeSubtotalCents(lines);
  const cadenceRule = getCadenceRule(cadence);
  const cadenceDiscountedCents = applyCadenceDiscount(rawSubtotalCents, cadence);
  const cadenceDiscountCents = rawSubtotalCents - cadenceDiscountedCents;

  const couponResult = applyCouponStack(cadenceDiscountedCents, input.coupons ?? []);
  const appliedDiscounts: AppliedDiscount[] = [...couponResult.applied];
  if (cadenceDiscountCents > 0) {
    appliedDiscounts.unshift({
      code: \`CADENCE_\${cadence.toUpperCase()}_\${cadenceRule.months}M\`,
      discountCents: cadenceDiscountCents,
    });
  }

  const totalDiscountCents = cadenceDiscountCents + couponResult.totalDiscountCents;
  const taxableRawCents = computeTaxableSubtotalCents(lines);
  const taxableRatio = rawSubtotalCents > 0 ? taxableRawCents / rawSubtotalCents : 0;
  const taxableCents = Math.max(
    0,
    roundCents((rawSubtotalCents - totalDiscountCents) * taxableRatio),
  );
  const taxExempt = input.taxExempt ?? false;
  const taxCents = computeTaxCents(taxableCents, input.region, taxExempt);
  const totalCents = Math.max(0, rawSubtotalCents - totalDiscountCents) + taxCents;

  return {
    id: nextId("inv"),
    customerId: input.customerId.trim(),
    currency,
    region: input.region,
    cadence,
    status: "open",
    issuedAtMs,
    dueAtMs,
    lines,
    appliedDiscounts,
    subtotalCents: rawSubtotalCents,
    discountCents: totalDiscountCents,
    taxableCents,
    taxCents,
    totalCents,
    creditedCents: 0,
    creditNotes: [],
    taxExempt,
    ...(input.notes ? { notes: input.notes } : {}),
  };
}

export function transitionInvoiceStatus(invoice: Invoice, nextStatus: InvoiceStatus): Invoice {
  const allowed: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
    draft: ["open", "void"],
    open: ["paid", "partial_credit", "credited", "void"],
    paid: ["partial_credit", "credited"],
    partial_credit: ["partial_credit", "credited"],
    credited: [],
    void: [],
  };
  if (!allowed[invoice.status].includes(nextStatus)) {
    throw new ConflictError(\`Invalid invoice status transition: \${invoice.status} -> \${nextStatus}\`);
  }
  return { ...invoice, status: nextStatus };
}

export function markInvoicePaid(invoice: Invoice): Invoice {
  if (invoice.status === "paid") return { ...invoice };
  return transitionInvoiceStatus(invoice, "paid");
}

export function voidInvoice(invoice: Invoice, reason: string): Invoice {
  if (!reason.trim()) {
    throw new ValidationError("Void reason is required");
  }
  if (invoice.creditedCents > 0) {
    throw new ConflictError("Cannot void an invoice that already has credit notes");
  }
  const updated = transitionInvoiceStatus(invoice, "void");
  updated.notes = updated.notes ? \`\${updated.notes} | Void: \${reason}\` : \`Void: \${reason}\`;
  return updated;
}

export function allocateInvoiceAcrossCenters(
  invoice: Invoice,
  weights: readonly number[],
): Money[] {
  const shares = allocateCents(invoice.totalCents, weights);
  return shares.map((cents) => ({ cents, currency: invoice.currency }));
}

export function convertInvoiceMoney(invoice: Invoice, target: CurrencyCode): Money {
  return convertCurrency({ cents: invoice.totalCents - invoice.creditedCents, currency: invoice.currency }, target);
}

export function computeBalanceDue(invoice: Invoice): Money {
  return {
    cents: Math.max(0, invoice.totalCents - invoice.creditedCents),
    currency: invoice.currency,
  };
}

export function sumInvoiceBalances(invoices: readonly Invoice[], currency: CurrencyCode): Money {
  let acc: Money = { cents: 0, currency };
  for (const invoice of invoices) {
    const due = convertInvoiceMoney(invoice, currency);
    acc = addMoney(acc, due);
  }
  return acc;
}

export function computeAgingBuckets(invoices: readonly Invoice[], asOfMs: number): InvoiceAgingBucket[] {
  const buckets: InvoiceAgingBucket[] = [
    { bucket: "current", count: 0, totalDueCents: 0 },
    { bucket: "1_30", count: 0, totalDueCents: 0 },
    { bucket: "31_60", count: 0, totalDueCents: 0 },
    { bucket: "61_90", count: 0, totalDueCents: 0 },
    { bucket: "90_plus", count: 0, totalDueCents: 0 },
  ];
  for (const inv of invoices) {
    if (inv.status === "paid" || inv.status === "void" || inv.status === "credited") continue;
    const dueCents = Math.max(0, inv.totalCents - inv.creditedCents);
    if (dueCents === 0) continue;
    const overdueDays = Math.floor((asOfMs - inv.dueAtMs) / 86_400_000);
    const idx =
      overdueDays <= 0 ? 0 : overdueDays <= 30 ? 1 : overdueDays <= 60 ? 2 : overdueDays <= 90 ? 3 : 4;
    buckets[idx]!.count += 1;
    buckets[idx]!.totalDueCents += dueCents;
  }
  return buckets;
}

export function computeRevenueBreakdown(invoices: readonly Invoice[]): RevenueBreakdown {
  let grossCents = 0;
  let discountsCents = 0;
  let creditsCents = 0;
  let taxCents = 0;
  for (const inv of invoices) {
    if (inv.status === "void") continue;
    grossCents += inv.subtotalCents;
    discountsCents += inv.discountCents;
    creditsCents += inv.creditedCents;
    taxCents += inv.taxCents;
  }
  return {
    grossCents,
    discountsCents,
    creditsCents,
    taxCents,
    netCents: grossCents - discountsCents - creditsCents + taxCents,
  };
}

export function diffInvoices(before: Invoice, after: Invoice): InvoiceDiffReport {
  return {
    subtotalDeltaCents: after.subtotalCents - before.subtotalCents,
    taxDeltaCents: after.taxCents - before.taxCents,
    totalDeltaCents: after.totalCents - before.totalCents,
    creditedDeltaCents: after.creditedCents - before.creditedCents,
    statusChanged: before.status !== after.status,
  };
}

export function previewUpgradeProration(
  currentMonthlyCents: number,
  targetMonthlyCents: number,
  window: ProrationWindow,
  region: TaxRegion,
): { unusedCreditCents: number; newChargeCents: number; taxCents: number; totalDeltaCents: number } {
  const delta = computePlanSwitchDelta(currentMonthlyCents, targetMonthlyCents, window);
  const taxCents = delta.netDeltaCents > 0 ? computeTaxCents(delta.netDeltaCents, region) : 0;
  return {
    unusedCreditCents: delta.unusedCreditCents,
    newChargeCents: delta.newChargeCents,
    taxCents,
    totalDeltaCents: delta.netDeltaCents + taxCents,
  };
}

export function applyCreditNote(
  invoice: Invoice,
  credit: CreditNoteInput,
  options: CreditNoteOptions = {},
): { invoice: Invoice; creditNote: CreditNoteRecord } {
  if (invoice.status === "void") {
    throw new ConflictError("Cannot apply credit note to a void invoice");
  }
  if (!credit.reason.trim()) {
    throw new ValidationError("Credit note reason is required");
  }
  if (!Number.isFinite(credit.amountCents) || credit.amountCents < 0) {
    throw new ValidationError("Credit note amount must be non-negative");
  }

  const ratio =
    options.prorateRatio === undefined ? 1 : clamp(options.prorateRatio, 0, 1);
  // BUG: truncates prorated cents with Math.floor instead of Math.round
  const requestedCents = Math.floor(credit.amountCents * ratio);
  // BUG: caps against totalCents instead of remaining balance (totalCents - creditedCents)
  const capCents = invoice.totalCents;
  const appliedCents = Math.min(requestedCents, capCents);
  const newCreditedCents = invoice.creditedCents + appliedCents;
  const taxAdjustmentCents =
    invoice.totalCents > 0
      ? roundCents((appliedCents * invoice.taxCents) / invoice.totalCents)
      : 0;

  let nextStatus: InvoiceStatus = invoice.status;
  if (newCreditedCents === invoice.totalCents && invoice.totalCents > 0) {
    nextStatus = "credited";
  } else if (appliedCents > 0) {
    nextStatus = "partial_credit";
  }

  const creditNote: CreditNoteRecord = {
    id: nextId("crn"),
    invoiceId: invoice.id,
    reason: credit.reason.trim(),
    requestedCents,
    appliedCents,
    taxAdjustmentCents,
    issuedAtMs: credit.issuedAtMs ?? Date.now(),
  };

  const updated: Invoice = {
    ...invoice,
    creditedCents: newCreditedCents,
    status: nextStatus,
    creditNotes: [...invoice.creditNotes, creditNote],
  };

  return { invoice: updated, creditNote };
}

export function estimateProratedCredit(
  invoice: Invoice,
  ratio: number,
): number {
  const remaining = Math.max(0, invoice.totalCents - invoice.creditedCents);
  return Math.min(remaining, prorateAmount(invoice.totalCents, ratio));
}

export function renderInvoiceStatement(invoice: Invoice): string {
  const header = formatBillingSummary({
    invoiceId: invoice.id,
    customerId: invoice.customerId,
    cadence: invoice.cadence,
    currency: invoice.currency,
    subtotalCents: invoice.subtotalCents,
    discountCents: invoice.discountCents,
    taxCents: invoice.taxCents,
    totalCents: invoice.totalCents,
    creditedCents: invoice.creditedCents,
    status: invoice.status,
  });
  const lineRows = invoice.lines.map((line) => {
    const amount = formatMoney({ cents: computeLineTotalCents(line), currency: invoice.currency });
    return \`  - \${line.sku} x\${line.quantity}: \${line.description} (\${amount})\`;
  });
  return [header, "Lines:", ...lineRows, \`Plan: \${formatCadenceLabel(invoice.cadence)}\`].join("\\n");
}

export function toStoredInvoiceRecord(invoice: Invoice, updatedAtMs = Date.now()): StoredInvoiceRecord {
  return {
    id: invoice.id,
    customerId: invoice.customerId,
    status: invoice.status,
    totalCents: invoice.totalCents,
    creditedCents: invoice.creditedCents,
    currency: invoice.currency,
    cadence: invoice.cadence,
    updatedAtMs,
  };
}

export class InvoiceEngine {
  private readonly repo: InvoiceRepository;
  private readonly audit: AuditLogStore;
  private readonly logger: StructuredLogger;
  private readonly cache = new Map<string, Invoice>();

  constructor(
    repo = new InvoiceRepository(),
    audit = new AuditLogStore(),
    logger = createLogger("invoice-engine"),
  ) {
    this.repo = repo;
    this.audit = audit;
    this.logger = logger;
  }

  issue(input: CreateInvoiceInput, actorId = "system"): Invoice {
    const invoice = createInvoice(input);
    this.cache.set(invoice.id, invoice);
    this.repo.save(toStoredInvoiceRecord(invoice, invoice.issuedAtMs));
    this.audit.record({
      actorId,
      action: "invoice.issue",
      resource: "invoice",
      resourceId: invoice.id,
      tsMs: invoice.issuedAtMs,
      metadata: { cadence: invoice.cadence, totalCents: invoice.totalCents },
    });
    this.logger.info("Issued invoice", { invoiceId: invoice.id, cadence: invoice.cadence });
    return invoice;
  }

  get(id: string): Invoice | undefined {
    return this.cache.get(id);
  }

  credit(
    invoiceId: string,
    credit: CreditNoteInput,
    options: CreditNoteOptions = {},
  ): { invoice: Invoice; creditNote: CreditNoteRecord } {
    const existing = this.cache.get(invoiceId);
    if (!existing) {
      throw new ValidationError(\`Invoice not loaded: \${invoiceId}\`);
    }
    const result = applyCreditNote(existing, credit, options);
    this.cache.set(invoiceId, result.invoice);
    this.repo.save(toStoredInvoiceRecord(result.invoice, result.creditNote.issuedAtMs));
    this.audit.record({
      actorId: options.actorId ?? "system",
      action: "invoice.credit",
      resource: "invoice",
      resourceId: invoiceId,
      tsMs: result.creditNote.issuedAtMs,
      metadata: { appliedCents: result.creditNote.appliedCents },
    });
    return result;
  }

  pay(invoiceId: string, actorId = "system", nowMs = Date.now()): Invoice {
    const existing = this.cache.get(invoiceId);
    if (!existing) {
      throw new ValidationError(\`Invoice not loaded: \${invoiceId}\`);
    }
    const paid = markInvoicePaid(existing);
    this.cache.set(invoiceId, paid);
    this.repo.save(toStoredInvoiceRecord(paid, nowMs));
    this.audit.record({
      actorId,
      action: "invoice.pay",
      resource: "invoice",
      resourceId: invoiceId,
      tsMs: nowMs,
    });
    return paid;
  }

  issueBatch(inputs: readonly CreateInvoiceInput[], actorId = "system"): BatchInvoiceResult {
    const created: Invoice[] = [];
    const failed: Array<{ customerId: string; error: string }> = [];
    for (const input of inputs) {
      try {
        created.push(this.issue(input, actorId));
      } catch (err) {
        failed.push({
          customerId: input.customerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { created, failed };
  }

  summarize(invoiceId: string): string {
    const invoice = this.cache.get(invoiceId);
    if (!invoice) {
      throw new ValidationError(\`Invoice not loaded: \${invoiceId}\`);
    }
    return renderInvoiceStatement(invoice);
  }

  listAll(): Invoice[] {
    return [...this.cache.values()];
  }
}
`;

// --- src/scheduler/ ---

const SCHEDULER_BACKOFF_V1 = `import { ValidationError } from "../utils/errors.ts";
import { clamp } from "../utils/time.ts";

export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitterRatio: number;
  maxAttempts: number;
  resetWindowMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  multiplier: 2,
  jitterRatio: 0.25,
  maxAttempts: 6,
  resetWindowMs: 300_000,
};

export function validateRetryPolicy(policy: RetryPolicy): void {
  if (policy.baseDelayMs <= 0) throw new ValidationError("baseDelayMs must be positive");
  if (policy.maxDelayMs < policy.baseDelayMs) {
    throw new ValidationError("maxDelayMs must be >= baseDelayMs");
  }
  if (policy.multiplier < 1) throw new ValidationError("multiplier must be >= 1");
  if (policy.jitterRatio < 0 || policy.jitterRatio > 1) {
    throw new ValidationError("jitterRatio must be in [0, 1]");
  }
  if (policy.maxAttempts < 1) throw new ValidationError("maxAttempts must be >= 1");
}

export function isRetryExhausted(attempt: number, policy: RetryPolicy = DEFAULT_RETRY_POLICY): boolean {
  return attempt >= policy.maxAttempts;
}

export function shouldResetRetryWindow(
  lastAttemptMs: number,
  nowMs: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): boolean {
  if (lastAttemptMs <= 0) return false;
  return nowMs - lastAttemptMs >= policy.resetWindowMs;
}

export function computeRetryDelay(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  jitterRandom = 0,
): number {
  validateRetryPolicy(policy);
  // BUG 1: off-by-one shifts attempt === 0 to multiplier^1 instead of multiplier^0
  const effectiveAttempt = attempt <= 0 ? 1 : attempt;
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(policy.multiplier, effectiveAttempt));
  // BUG 2: jitter is not clamped to [0, 1] and final delay is not clamped to maxDelayMs
  const jitter = Math.round(raw * policy.jitterRatio * jitterRandom);
  return raw + jitter;
}

export function buildRetrySchedule(
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  jitterRandom = 0,
): number[] {
  const delays: number[] = [];
  for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
    delays.push(computeRetryDelay(attempt, policy, jitterRandom));
  }
  return delays;
}
`;

const SCHEDULER_CRON_EXPR = `import { ValidationError } from "../utils/errors.ts";

export interface ParsedCron {
  raw: string;
  everyMinutes: number;
}

export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim();
  const everyMatch = /^\\*\\/(\\d+)\\s+\\*\\s+\\*\\s+\\*\\s+\\*$/.exec(trimmed);
  if (everyMatch) {
    const minutes = Number(everyMatch[1]);
    if (minutes <= 0 || minutes > 60) {
      throw new ValidationError(\`Invalid minute step: \${expr}\`);
    }
    return { raw: trimmed, everyMinutes: minutes };
  }
  if (trimmed === "@hourly") return { raw: trimmed, everyMinutes: 60 };
  if (trimmed === "@daily") return { raw: trimmed, everyMinutes: 1440 };
  if (trimmed === "0 * * * *") return { raw: trimmed, everyMinutes: 60 };
  if (trimmed === "0 0 * * *") return { raw: trimmed, everyMinutes: 1440 };
  throw new ValidationError(\`Unsupported cron expression: \${expr}\`);
}

export function nextCronTickMs(expr: string, fromMs: number): number {
  const parsed = parseCronExpression(expr);
  const stepMs = parsed.everyMinutes * 60_000;
  return Math.floor(fromMs / stepMs) * stepMs + stepMs;
}
`;

const SCHEDULER_JOB_QUEUE = `export interface QueuedJob {
  id: string;
  priority: number;
  runAtMs: number;
  payload: Record<string, unknown>;
}

export class PriorityJobQueue {
  private readonly items: QueuedJob[] = [];

  enqueue(job: QueuedJob): void {
    this.items.push(job);
    this.items.sort((a, b) => a.runAtMs - b.runAtMs || b.priority - a.priority);
  }

  peek(): QueuedJob | undefined {
    return this.items[0];
  }

  dequeueReady(nowMs: number): QueuedJob[] {
    const ready: QueuedJob[] = [];
    while (this.items.length > 0 && this.items[0]!.runAtMs <= nowMs) {
      ready.push(this.items.shift()!);
    }
    return ready;
  }

  removeById(id: string): boolean {
    const idx = this.items.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    return true;
  }

  size(): number {
    return this.items.length;
  }

  list(): readonly QueuedJob[] {
    return this.items;
  }
}
`;

const SCHEDULER_DEAD_LETTER = `export interface DeadLetterEntry {
  jobId: string;
  name: string;
  attempts: number;
  reason: string;
  failedAtMs: number;
}

export class DeadLetterQueue {
  private readonly entries: DeadLetterEntry[] = [];

  push(entry: DeadLetterEntry): void {
    this.entries.push({ ...entry });
  }

  popAll(): DeadLetterEntry[] {
    const copy = [...this.entries];
    this.entries.length = 0;
    return copy;
  }

  list(): readonly DeadLetterEntry[] {
    return this.entries;
  }

  findByJobId(jobId: string): DeadLetterEntry[] {
    return this.entries.filter((e) => e.jobId === jobId);
  }

  size(): number {
    return this.entries.length;
  }
}
`;

// Large File 2 (~600 lines): src/scheduler/cron-planner.ts
const SCHEDULER_CRON_PLANNER = `import { nextId } from "../utils/crypto-hash.ts";
import { ConflictError, NotFoundError, ValidationError } from "../utils/errors.ts";
import { createLogger, type StructuredLogger } from "../utils/logger.ts";
import { clamp } from "../utils/time.ts";
import { AuditLogStore } from "../storage/audit-log.ts";
import { JobRepository, type StoredJobRecord } from "../storage/job-repo.ts";
import {
  computeRetryDelay,
  DEFAULT_RETRY_POLICY,
  isRetryExhausted,
  shouldResetRetryWindow,
  validateRetryPolicy,
  type RetryPolicy,
} from "./backoff.ts";
import { nextCronTickMs, parseCronExpression } from "./cron-expr.ts";
import { DeadLetterQueue } from "./dead-letter.ts";
import { PriorityJobQueue, type QueuedJob } from "./job-queue.ts";

export type JobRunStatus = "scheduled" | "running" | "succeeded" | "retrying" | "dead_letter";

export interface PlannedJob {
  id: string;
  name: string;
  cron: string;
  priority: number;
  enabled: boolean;
  attempts: number;
  lastAttemptMs: number;
  nextRunAtMs: number;
  lastStatus: JobRunStatus;
  policy: RetryPolicy;
  tags: string[];
  payload: Record<string, unknown>;
}

export interface RegisterJobInput {
  name: string;
  cron: string;
  priority?: number;
  enabled?: boolean;
  policy?: Partial<RetryPolicy>;
  tags?: string[];
  payload?: Record<string, unknown>;
  nowMs?: number;
}

export interface RetryPlan {
  jobId: string;
  exhausted: boolean;
  resetWindowTriggered: boolean;
  attemptUsed: number;
  nextAttempt: number;
  delayMs: number;
  scheduledAtMs: number;
}

export interface PlannerTickResult {
  tickMs: number;
  dispatched: PlannedJob[];
  skippedDisabled: number;
}

export interface PlannerStats {
  totalJobs: number;
  enabledJobs: number;
  retryingJobs: number;
  deadLetterCount: number;
  queueDepth: number;
}

export interface JobRunRecord {
  runId: string;
  jobId: string;
  startedAtMs: number;
  finishedAtMs?: number;
  status: JobRunStatus;
  attempt: number;
  error?: string;
}

export interface JobExecutionWindow {
  jobId: string;
  fromMs: number;
  toMs: number;
  ticks: number[];
}

export function mergeRetryPolicy(overrides?: Partial<RetryPolicy>): RetryPolicy {
  const merged: RetryPolicy = {
    baseDelayMs: overrides?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: overrides?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
    multiplier: overrides?.multiplier ?? DEFAULT_RETRY_POLICY.multiplier,
    jitterRatio: overrides?.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio,
    maxAttempts: overrides?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
    resetWindowMs: overrides?.resetWindowMs ?? DEFAULT_RETRY_POLICY.resetWindowMs,
  };
  validateRetryPolicy(merged);
  return merged;
}

export function normalizeJobTags(tags: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = tag.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.sort();
}

export function validateJobName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new ValidationError("Job name is required");
  }
  if (trimmed.length > 80) {
    throw new ValidationError("Job name must be 80 characters or fewer");
  }
  return trimmed;
}

export function computeFutureTicks(cron: string, startMs: number, count: number): number[] {
  if (count <= 0) return [];
  const ticks: number[] = [];
  let cursor = startMs;
  for (let i = 0; i < count; i += 1) {
    const next = nextCronTickMs(cron, cursor);
    ticks.push(next);
    cursor = next;
  }
  return ticks;
}

export function computeExecutionWindow(job: PlannedJob, fromMs: number, toMs: number): JobExecutionWindow {
  if (toMs < fromMs) {
    throw new ValidationError("Execution window end must be >= start");
  }
  const ticks: number[] = [];
  let cursor = fromMs;
  let guard = 0;
  while (guard < 500) {
    const next = nextCronTickMs(job.cron, cursor);
    if (next > toMs) break;
    ticks.push(next);
    cursor = next;
    guard += 1;
  }
  return { jobId: job.id, fromMs, toMs, ticks };
}

export function sortJobsByPriority(jobs: readonly PlannedJob[]): PlannedJob[] {
  return [...jobs].sort(
    (a, b) => a.nextRunAtMs - b.nextRunAtMs || b.priority - a.priority || a.name.localeCompare(b.name),
  );
}

export function filterJobsByTag(jobs: readonly PlannedJob[], tag: string): PlannedJob[] {
  const needle = tag.trim().toLowerCase();
  return jobs.filter((job) => job.tags.includes(needle));
}

export function formatJobSummary(job: PlannedJob): string {
  const state = job.enabled ? job.lastStatus : "disabled";
  return \`\${job.id} [\${state}] \${job.name} (\${job.cron}) attempts=\${job.attempts} next=\${job.nextRunAtMs}\`;
}

export function toStoredJobRecord(job: PlannedJob): StoredJobRecord {
  return {
    id: job.id,
    name: job.name,
    cron: job.cron,
    attempts: job.attempts,
    lastAttemptMs: job.lastAttemptMs,
    nextRunAtMs: job.nextRunAtMs,
    enabled: job.enabled,
  };
}

export function cloneJob(job: PlannedJob): PlannedJob {
  return {
    ...job,
    policy: { ...job.policy },
    tags: [...job.tags],
    payload: { ...job.payload },
  };
}

export function estimateBackoffCeiling(policy: RetryPolicy): number {
  let total = 0;
  for (let i = 0; i < policy.maxAttempts; i += 1) {
    total += computeRetryDelay(i, policy, 0);
  }
  return total;
}

export function buildRetryHistogram(
  plans: readonly RetryPlan[],
): Record<"immediate" | "short" | "medium" | "long" | "exhausted", number> {
  const counts = { immediate: 0, short: 0, medium: 0, long: 0, exhausted: 0 };
  for (const plan of plans) {
    if (plan.exhausted) counts.exhausted += 1;
    else if (plan.delayMs <= 500) counts.immediate += 1;
    else if (plan.delayMs <= 5_000) counts.short += 1;
    else if (plan.delayMs <= 20_000) counts.medium += 1;
    else counts.long += 1;
  }
  return counts;
}

export function detectOverlappingRuns(
  windows: readonly JobExecutionWindow[],
): Array<{ tickMs: number; jobIds: string[] }> {
  const map = new Map<number, string[]>();
  for (const win of windows) {
    for (const tick of win.ticks) {
      const list = map.get(tick) ?? [];
      list.push(win.jobId);
      map.set(tick, list);
    }
  }
  const overlaps: Array<{ tickMs: number; jobIds: string[] }> = [];
  for (const [tickMs, jobIds] of map.entries()) {
    if (jobIds.length > 1) {
      overlaps.push({ tickMs, jobIds: jobIds.sort() });
    }
  }
  return overlaps.sort((a, b) => a.tickMs - b.tickMs);
}

export function computeQueueLoad(queue: PriorityJobQueue, windowStartMs: number, windowEndMs: number): number {
  return queue
    .list()
    .filter((item) => item.runAtMs >= windowStartMs && item.runAtMs <= windowEndMs).length;
}

export function createQueuedEntry(job: PlannedJob): QueuedJob {
  return {
    id: job.id,
    priority: job.priority,
    runAtMs: job.nextRunAtMs,
    payload: { name: job.name, cron: job.cron, ...job.payload },
  };
}

export function compareNextRun(a: PlannedJob, b: PlannedJob): number {
  if (a.nextRunAtMs !== b.nextRunAtMs) return a.nextRunAtMs - b.nextRunAtMs;
  return b.priority - a.priority;
}

export function isJobDue(job: PlannedJob, nowMs: number): boolean {
  return job.enabled && job.nextRunAtMs <= nowMs;
}

export function formatRetryPolicy(policy: RetryPolicy): string {
  return \`base=\${policy.baseDelayMs}ms max=\${policy.maxDelayMs}ms x\${policy.multiplier} jitter=\${policy.jitterRatio} maxAttempts=\${policy.maxAttempts} reset=\${policy.resetWindowMs}ms\`;
}

export function computeNextNominalRun(job: PlannedJob, nowMs: number): number {
  return nextCronTickMs(job.cron, nowMs);
}

export function computeRetryJitterBudget(policy: RetryPolicy): number {
  return Math.round(policy.maxDelayMs * policy.jitterRatio);
}

export function capRetryDelay(delayMs: number, policy: RetryPolicy): number {
  return clamp(Math.round(delayMs), 0, policy.maxDelayMs);
}

export function countJobsByStatus(jobs: readonly PlannedJob[]): Record<JobRunStatus, number> {
  const counts: Record<JobRunStatus, number> = {
    scheduled: 0,
    running: 0,
    succeeded: 0,
    retrying: 0,
    dead_letter: 0,
  };
  for (const job of jobs) {
    counts[job.lastStatus] += 1;
  }
  return counts;
}

export function extractJobIds(jobs: readonly PlannedJob[]): string[] {
  return jobs.map((j) => j.id);
}

export function hasTag(job: PlannedJob, tag: string): boolean {
  return job.tags.includes(tag.trim().toLowerCase());
}

export function computeAverageAttempts(jobs: readonly PlannedJob[]): number {
  if (jobs.length === 0) return 0;
  const total = jobs.reduce((sum, job) => sum + job.attempts, 0);
  return total / jobs.length;
}

export function findDueJobIds(jobs: readonly PlannedJob[], nowMs: number): string[] {
  return jobs.filter((job) => isJobDue(job, nowMs)).map((job) => job.id);
}

export function summarizePlannerHealth(stats: PlannerStats): "healthy" | "degraded" | "critical" {
  if (stats.deadLetterCount >= 5) return "critical";
  if (stats.deadLetterCount > 0 || stats.retryingJobs > 3) return "degraded";
  return "healthy";
}

export function describeRetryPlan(plan: RetryPlan): string {
  if (plan.exhausted) {
    return \`Job \${plan.jobId} exhausted after attempt \${plan.attemptUsed}\`;
  }
  const resetNote = plan.resetWindowTriggered ? " (window reset)" : "";
  return \`Job \${plan.jobId} retry in \${plan.delayMs}ms (attempt \${plan.attemptUsed} -> \${plan.nextAttempt})\${resetNote}\`;
}

export function hasPendingRetries(jobs: readonly PlannedJob[]): boolean {
  return jobs.some((job) => job.lastStatus === "retrying");
}

export function getHighPriorityJobs(jobs: readonly PlannedJob[], minPriority = 5): PlannedJob[] {
  return jobs.filter((job) => job.priority >= minPriority);
}

export function buildJobLookupMap(jobs: readonly PlannedJob[]): Map<string, PlannedJob> {
  const map = new Map<string, PlannedJob>();
  for (const job of jobs) {
    map.set(job.id, job);
  }
  return map;
}

export function computeMinimumNextRun(jobs: readonly PlannedJob[]): number | undefined {
  let min: number | undefined;
  for (const job of jobs) {
    if (!job.enabled) continue;
    if (min === undefined || job.nextRunAtMs < min) {
      min = job.nextRunAtMs;
    }
  }
  return min;
}

export function isRetryWindowExpired(
  lastAttemptMs: number,
  nowMs: number,
  resetWindowMs: number,
): boolean {
  if (lastAttemptMs <= 0) return false;
  return nowMs - lastAttemptMs >= resetWindowMs;
}

export function groupJobsByTag(jobs: readonly PlannedJob[]): Record<string, PlannedJob[]> {
  const grouped: Record<string, PlannedJob[]> = {};
  for (const job of jobs) {
    for (const tag of job.tags) {
      const list = grouped[tag] ?? [];
      list.push(job);
      grouped[tag] = list;
    }
  }
  return grouped;
}

export function estimateDailyRuns(cron: string): number {
  const parsed = parseCronExpression(cron);
  return Math.max(1, Math.floor(1440 / parsed.everyMinutes));
}

export function computeCronSpanCount(cron: string, startMs: number, endMs: number): number {
  if (endMs <= startMs) return 0;
  const parsed = parseCronExpression(cron);
  return Math.floor((endMs - startMs) / (parsed.everyMinutes * 60_000));
}

export function findIdleJobs(jobs: readonly PlannedJob[], cutoffMs: number): PlannedJob[] {
  return jobs.filter((job) => job.lastAttemptMs === 0 || job.lastAttemptMs < cutoffMs);
}

export function buildJobHealthSnapshot(jobs: readonly PlannedJob[], deadLetterCount: number): {
  status: "healthy" | "degraded" | "critical";
  activeCount: number;
  retryingCount: number;
  disabledCount: number;
} {
  let activeCount = 0;
  let retryingCount = 0;
  let disabledCount = 0;
  for (const job of jobs) {
    if (!job.enabled) disabledCount += 1;
    else activeCount += 1;
    if (job.lastStatus === "retrying") retryingCount += 1;
  }
  const status = deadLetterCount >= 5 ? "critical" : deadLetterCount > 0 || retryingCount > 3 ? "degraded" : "healthy";
  return { status, activeCount, retryingCount, disabledCount };
}

export function formatPlannerSummaryLine(stats: PlannerStats): string {
  return \`jobs=\${stats.totalJobs} enabled=\${stats.enabledJobs} retrying=\${stats.retryingJobs} dlq=\${stats.deadLetterCount} queue=\${stats.queueDepth}\`;
}

export function isPolicyStrict(policy: RetryPolicy): boolean {
  return policy.maxAttempts <= 3 && policy.maxDelayMs <= 10_000;
}

export function scheduleNextRetry(
  job: Pick<PlannedJob, "id" | "attempts" | "lastAttemptMs" | "policy">,
  nowMs: number,
  jitterRandom = 0,
): RetryPlan {
  const resetWindowTriggered = shouldResetRetryWindow(job.lastAttemptMs, nowMs, job.policy);
  // BUG: ignores resetWindowTriggered and always uses job.attempts instead of resetting to 0
  const attemptUsed = job.attempts;
  if (!resetWindowTriggered && isRetryExhausted(attemptUsed, job.policy)) {
    return {
      jobId: job.id,
      exhausted: true,
      resetWindowTriggered,
      attemptUsed,
      nextAttempt: attemptUsed,
      delayMs: 0,
      scheduledAtMs: nowMs,
    };
  }
  const delayMs = computeRetryDelay(attemptUsed, job.policy, jitterRandom);
  return {
    jobId: job.id,
    exhausted: false,
    resetWindowTriggered,
    attemptUsed,
    nextAttempt: attemptUsed + 1,
    delayMs,
    scheduledAtMs: nowMs + delayMs,
  };
}

export class CronPlanner {
  private readonly jobs = new Map<string, PlannedJob>();
  private readonly history: JobRunRecord[] = [];
  private readonly queue = new PriorityJobQueue();
  private readonly deadLetters = new DeadLetterQueue();
  private readonly repo: JobRepository;
  private readonly audit: AuditLogStore;
  private readonly logger: StructuredLogger;

  constructor(
    repo = new JobRepository(),
    audit = new AuditLogStore(),
    logger = createLogger("cron-planner"),
  ) {
    this.repo = repo;
    this.audit = audit;
    this.logger = logger;
  }

  register(input: RegisterJobInput): PlannedJob {
    const name = validateJobName(input.name);
    const parsed = parseCronExpression(input.cron);
    const policy = mergeRetryPolicy(input.policy);
    const nowMs = input.nowMs ?? Date.now();
    const nextRunAtMs = nextCronTickMs(parsed.raw, nowMs);
    const job: PlannedJob = {
      id: nextId("job"),
      name,
      cron: parsed.raw,
      priority: input.priority ?? 1,
      enabled: input.enabled ?? true,
      attempts: 0,
      lastAttemptMs: 0,
      nextRunAtMs,
      lastStatus: "scheduled",
      policy,
      tags: normalizeJobTags(input.tags),
      payload: { ...(input.payload ?? {}) },
    };
    this.jobs.set(job.id, job);
    this.repo.upsert(toStoredJobRecord(job));
    if (job.enabled) {
      this.queue.enqueue(createQueuedEntry(job));
    }
    this.audit.record({
      actorId: "scheduler",
      action: "job.register",
      resource: "job",
      resourceId: job.id,
      tsMs: nowMs,
      metadata: { cron: job.cron, name: job.name },
    });
    return cloneJob(job);
  }

  get(jobId: string): PlannedJob | undefined {
    const found = this.jobs.get(jobId);
    return found ? cloneJob(found) : undefined;
  }

  require(jobId: string): PlannedJob {
    const found = this.jobs.get(jobId);
    if (!found) throw new NotFoundError("Job", jobId);
    return cloneJob(found);
  }

  enable(jobId: string, nowMs = Date.now()): PlannedJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new NotFoundError("Job", jobId);
    job.enabled = true;
    job.nextRunAtMs = nextCronTickMs(job.cron, nowMs);
    this.queue.removeById(job.id);
    this.queue.enqueue(createQueuedEntry(job));
    this.repo.upsert(toStoredJobRecord(job));
    return cloneJob(job);
  }

  disable(jobId: string): PlannedJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new NotFoundError("Job", jobId);
    job.enabled = false;
    this.queue.removeById(job.id);
    this.repo.upsert(toStoredJobRecord(job));
    return cloneJob(job);
  }

  tick(nowMs: number): PlannerTickResult {
    const ready = this.queue.dequeueReady(nowMs);
    const dispatched: PlannedJob[] = [];
    let skippedDisabled = 0;
    for (const item of ready) {
      const job = this.jobs.get(item.id);
      if (!job || !job.enabled) {
        skippedDisabled += 1;
        continue;
      }
      job.lastStatus = "running";
      this.history.push({
        runId: nextId("run"),
        jobId: job.id,
        startedAtMs: nowMs,
        status: "running",
        attempt: job.attempts,
      });
      dispatched.push(cloneJob(job));
    }
    return { tickMs: nowMs, dispatched, skippedDisabled };
  }

  recordSuccess(jobId: string, nowMs: number): PlannedJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new NotFoundError("Job", jobId);
    job.attempts = 0;
    job.lastAttemptMs = nowMs;
    job.lastStatus = "succeeded";
    job.nextRunAtMs = nextCronTickMs(job.cron, nowMs);
    this.queue.removeById(job.id);
    if (job.enabled) this.queue.enqueue(createQueuedEntry(job));
    this.repo.upsert(toStoredJobRecord(job));
    return cloneJob(job);
  }

  recordFailure(jobId: string, reason: string, nowMs: number, jitterRandom = 0): RetryPlan {
    const job = this.jobs.get(jobId);
    if (!job) throw new NotFoundError("Job", jobId);
    const plan = scheduleNextRetry(job, nowMs, jitterRandom);
    job.lastAttemptMs = nowMs;
    this.queue.removeById(job.id);
    if (plan.exhausted) {
      job.lastStatus = "dead_letter";
      this.deadLetters.push({
        jobId: job.id,
        name: job.name,
        attempts: job.attempts,
        reason,
        failedAtMs: nowMs,
      });
      this.logger.warn("Job moved to dead-letter queue", { jobId: job.id, reason });
    } else {
      job.attempts = plan.nextAttempt;
      job.lastStatus = "retrying";
      job.nextRunAtMs = plan.scheduledAtMs;
      if (job.enabled) this.queue.enqueue(createQueuedEntry(job));
    }
    this.repo.upsert(toStoredJobRecord(job));
    this.history.push({
      runId: nextId("run"),
      jobId: job.id,
      startedAtMs: nowMs,
      finishedAtMs: nowMs,
      status: job.lastStatus,
      attempt: plan.attemptUsed,
      error: reason,
    });
    return plan;
  }

  replayDeadLetters(nowMs: number): PlannedJob[] {
    const entries = this.deadLetters.popAll();
    const replayed: PlannedJob[] = [];
    for (const entry of entries) {
      const job = this.jobs.get(entry.jobId);
      if (!job) continue;
      if (!job.enabled) {
        throw new ConflictError(\`Cannot replay disabled job: \${job.id}\`);
      }
      job.attempts = 0;
      job.lastStatus = "scheduled";
      job.nextRunAtMs = nowMs;
      this.queue.removeById(job.id);
      this.queue.enqueue(createQueuedEntry(job));
      this.repo.upsert(toStoredJobRecord(job));
      replayed.push(cloneJob(job));
    }
    return replayed;
  }

  listJobs(): PlannedJob[] {
    return sortJobsByPriority([...this.jobs.values()].map(cloneJob));
  }

  listHistory(jobId?: string): JobRunRecord[] {
    return jobId ? this.history.filter((r) => r.jobId === jobId) : [...this.history];
  }

  listDeadLetters(): readonly { jobId: string; name: string; attempts: number; reason: string; failedAtMs: number }[] {
    return this.deadLetters.list();
  }

  stats(): PlannerStats {
    const all = [...this.jobs.values()];
    return {
      totalJobs: all.length,
      enabledJobs: all.filter((j) => j.enabled).length,
      retryingJobs: all.filter((j) => j.lastStatus === "retrying").length,
      deadLetterCount: this.deadLetters.size(),
      queueDepth: this.queue.size(),
    };
  }
}
`;

// --- src/api/ ---

const API_HTTP_TYPES = `export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type HttpHeaders = Record<string, string>;

export interface HttpRequest {
  method: HttpMethod;
  path: string;
  headers: HttpHeaders;
  query?: Record<string, string>;
  body?: unknown;
  clientIp?: string;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: HttpHeaders;
  body: T;
}

export interface RouteMatch {
  pattern: string;
  params: Record<string, string>;
}

export function normalizeHeaderName(name: string): string {
  return name.trim().toLowerCase();
}

export function getHeader(headers: HttpHeaders, name: string): string | undefined {
  const target = normalizeHeaderName(name);
  for (const [key, value] of Object.entries(headers)) {
    if (normalizeHeaderName(key) === target) return value;
  }
  return undefined;
}
`;

const API_RATE_LIMITER = `import { ValidationError } from "../utils/errors.ts";

export interface RateLimitPolicy {
  limit: number;
  windowMs: number;
  burstCapacity?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterMs: number;
}

interface BucketState {
  count: number;
  windowStartMs: number;
}

export class TokenBucketLimiter {
  private readonly policy: RateLimitPolicy;
  private readonly buckets = new Map<string, BucketState>();

  constructor(policy: RateLimitPolicy) {
    if (policy.limit <= 0) throw new ValidationError("Rate limit must be positive");
    if (policy.windowMs <= 0) throw new ValidationError("Rate limit windowMs must be positive");
    this.policy = { ...policy };
  }

  getPolicy(): RateLimitPolicy {
    return { ...this.policy };
  }

  // TODO: support burstCapacity refill and expose formatRateLimitHeaders(decision)
  consume(key: string, nowMs = Date.now(), cost = 1): RateLimitDecision {
    const safeCost = Math.max(1, cost);
    let bucket = this.buckets.get(key);
    if (!bucket || nowMs - bucket.windowStartMs >= this.policy.windowMs) {
      bucket = { count: 0, windowStartMs: nowMs };
      this.buckets.set(key, bucket);
    }
    const resetAtMs = bucket.windowStartMs + this.policy.windowMs;
    if (bucket.count + safeCost > this.policy.limit) {
      return {
        allowed: false,
        limit: this.policy.limit,
        remaining: Math.max(0, this.policy.limit - bucket.count),
        resetAtMs,
        retryAfterMs: Math.max(0, resetAtMs - nowMs),
      };
    }
    bucket.count += safeCost;
    return {
      allowed: true,
      limit: this.policy.limit,
      remaining: Math.max(0, this.policy.limit - bucket.count),
      resetAtMs,
      retryAfterMs: 0,
    };
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }
}

export function createRateLimitKey(clientIp: string | undefined, routeKey: string): string {
  return \`\${clientIp ?? "anonymous"}:\${routeKey}\`;
}
`;

const API_MIDDLEWARE = `import { nextId } from "../utils/crypto-hash.ts";
import { toErrorPayload } from "../utils/errors.ts";
import type { HttpRequest, HttpResponse } from "./http-types.ts";

export function withRequestId(req: HttpRequest, res: HttpResponse): HttpResponse {
  const existing = req.headers["x-request-id"] ?? req.headers["X-Request-Id"];
  const requestId = existing ?? nextId("req");
  return {
    ...res,
    headers: {
      ...res.headers,
      "X-Request-Id": requestId,
    },
  };
}

export function withCors(res: HttpResponse, origin = "*"): HttpResponse {
  return {
    ...res,
    headers: {
      ...res.headers,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Request-Id",
    },
  };
}

export function withTiming(res: HttpResponse, startMs: number, endMs = Date.now()): HttpResponse {
  return {
    ...res,
    headers: {
      ...res.headers,
      "X-Response-Time-Ms": String(Math.max(0, Math.round(endMs - startMs))),
    },
  };
}

export function withErrorBoundary(fn: () => HttpResponse): HttpResponse {
  try {
    return fn();
  } catch (err) {
    const payload = toErrorPayload(err);
    return {
      status: payload.status,
      headers: { "Content-Type": "application/json" },
      body: { error: payload.code, message: payload.message },
    };
  }
}
`;

const API_BILLING_HANDLERS = `import {
  InvoiceEngine,
  type CreateInvoiceInput,
  type CreditNoteInput,
  type CreditNoteOptions,
} from "../billing/invoice-engine.ts";
import { ValidationError } from "../utils/errors.ts";
import type { HttpRequest, HttpResponse } from "./http-types.ts";

export function handleCreateInvoice(engine: InvoiceEngine, req: HttpRequest, actorId: string): HttpResponse {
  const body = req.body as Partial<CreateInvoiceInput> | undefined;
  if (!body || !body.customerId || !body.region || !Array.isArray(body.lines)) {
    throw new ValidationError("Missing required invoice fields");
  }
  const invoice = engine.issue(body as CreateInvoiceInput, actorId);
  return {
    status: 201,
    headers: { "Content-Type": "application/json" },
    body: invoice,
  };
}

export function handleGetInvoice(engine: InvoiceEngine, invoiceId: string): HttpResponse {
  const invoice = engine.get(invoiceId);
  if (!invoice) {
    return {
      status: 404,
      headers: { "Content-Type": "application/json" },
      body: { error: "NOT_FOUND", message: \`Invoice not found: \${invoiceId}\` },
    };
  }
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: invoice,
  };
}

export function handleApplyCredit(
  engine: InvoiceEngine,
  invoiceId: string,
  req: HttpRequest,
  actorId: string,
): HttpResponse {
  const body = req.body as (Partial<CreditNoteInput> & { prorateRatio?: number }) | undefined;
  if (!body || typeof body.amountCents !== "number" || !body.reason) {
    throw new ValidationError("Credit amountCents and reason are required");
  }
  const options: CreditNoteOptions = {
    actorId,
    ...(body.prorateRatio !== undefined ? { prorateRatio: body.prorateRatio } : {}),
  };
  const result = engine.credit(invoiceId, { reason: body.reason, amountCents: body.amountCents }, options);
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: result,
  };
}

export function handleInvoiceSummary(engine: InvoiceEngine, invoiceId: string): HttpResponse {
  const summary = engine.summarize(invoiceId);
  return {
    status: 200,
    headers: { "Content-Type": "text/plain" },
    body: summary,
  };
}

export function handleListInvoices(engine: InvoiceEngine): HttpResponse {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: { items: engine.listAll() },
  };
}
`;

const API_SCHEDULER_HANDLERS = `import { CronPlanner, type RegisterJobInput } from "../scheduler/cron-planner.ts";
import { ValidationError } from "../utils/errors.ts";
import type { HttpRequest, HttpResponse } from "./http-types.ts";

export function handleRegisterJob(planner: CronPlanner, req: HttpRequest, nowMs: number): HttpResponse {
  const body = req.body as Partial<RegisterJobInput> | undefined;
  if (!body || !body.name || !body.cron) {
    throw new ValidationError("Job name and cron are required");
  }
  const job = planner.register({
    name: body.name,
    cron: body.cron,
    ...(body.priority !== undefined ? { priority: body.priority } : {}),
    ...(body.policy ? { policy: body.policy } : {}),
    ...(body.tags ? { tags: body.tags } : {}),
    nowMs,
  });
  return {
    status: 201,
    headers: { "Content-Type": "application/json" },
    body: job,
  };
}

export function handleListJobs(planner: CronPlanner): HttpResponse {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: { items: planner.listJobs(), stats: planner.stats() },
  };
}

export function handleTriggerFailure(
  planner: CronPlanner,
  jobId: string,
  req: HttpRequest,
  nowMs: number,
): HttpResponse {
  const body = req.body as { reason?: string; jitterRandom?: number } | undefined;
  const reason = body?.reason ?? "manual-failure";
  const plan = planner.recordFailure(jobId, reason, nowMs, body?.jitterRandom ?? 0);
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: plan,
  };
}

export function handlePlannerTick(planner: CronPlanner, nowMs: number): HttpResponse {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: planner.tick(nowMs),
  };
}
`;

// Large File 3 (~550 lines): src/api/router.ts
const API_ROUTER = `import { SessionGuard } from "../auth/session-guard.ts";
import { InvoiceEngine } from "../billing/invoice-engine.ts";
import { CronPlanner } from "../scheduler/cron-planner.ts";
import { AuditLogStore } from "../storage/audit-log.ts";
import { UserRepository } from "../storage/user-repo.ts";
import { createLogger, type StructuredLogger } from "../utils/logger.ts";
import { systemClock, type Clock } from "../utils/time.ts";
import {
  handleApplyCredit,
  handleCreateInvoice,
  handleGetInvoice,
  handleInvoiceSummary,
  handleListInvoices,
} from "./billing-handlers.ts";
import {
  getHeader,
  type HttpMethod,
  type HttpRequest,
  type HttpResponse,
  type RouteMatch,
} from "./http-types.ts";
import { withCors, withErrorBoundary, withRequestId, withTiming } from "./middleware.ts";
import {
  createRateLimitKey,
  TokenBucketLimiter,
  type RateLimitDecision,
  type RateLimitPolicy,
} from "./rate-limiter.ts";
import {
  handleListJobs,
  handlePlannerTick,
  handleRegisterJob,
  handleTriggerFailure,
} from "./scheduler-handlers.ts";

export interface RouteDefinition {
  id: string;
  method: HttpMethod;
  pattern: string;
  public?: boolean;
  description: string;
}

export interface RouterMetricsSnapshot {
  totalRequests: number;
  statusCounts: Record<string, number>;
  rateLimitedCount: number;
  routeHits: Record<string, number>;
}

export interface RouterDependencies {
  invoiceEngine?: InvoiceEngine;
  cronPlanner?: CronPlanner;
  sessionGuard?: SessionGuard;
  rateLimiter?: TokenBucketLimiter;
  auditLog?: AuditLogStore;
  logger?: StructuredLogger;
  clock?: Clock;
  corsOrigin?: string;
}

export interface RouteHealthReport {
  status: "ok" | "degraded";
  invoices: number;
  jobs: number;
  deadLetters: number;
  auditEvents: number;
  tsMs: number;
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  limit: 60,
  windowMs: 60_000,
};

export const REGISTERED_ROUTES: readonly RouteDefinition[] = [
  { id: "health", method: "GET", pattern: "/health", public: true, description: "Service health probe" },
  { id: "routes", method: "GET", pattern: "/routes", public: true, description: "List API routes" },
  { id: "metrics", method: "GET", pattern: "/metrics", description: "Router metrics snapshot" },
  { id: "invoices.list", method: "GET", pattern: "/invoices", description: "List invoices" },
  { id: "invoices.create", method: "POST", pattern: "/invoices", description: "Issue new invoice" },
  { id: "invoices.get", method: "GET", pattern: "/invoices/:id", description: "Fetch invoice by id" },
  { id: "invoices.credit", method: "POST", pattern: "/invoices/:id/credits", description: "Apply credit note" },
  { id: "invoices.summary", method: "GET", pattern: "/invoices/:id/summary", description: "Plain text summary" },
  { id: "jobs.list", method: "GET", pattern: "/jobs", description: "List scheduled jobs" },
  { id: "jobs.create", method: "POST", pattern: "/jobs", description: "Register scheduled job" },
  { id: "jobs.fail", method: "POST", pattern: "/jobs/:id/fail", description: "Record job failure" },
  { id: "jobs.tick", method: "POST", pattern: "/jobs/tick", description: "Run scheduler tick" },
  { id: "audit.recent", method: "GET", pattern: "/audit", description: "List recent audit events" },
];

export function splitPathSegments(rawPath: string): string[] {
  const clean = rawPath.split("?")[0] ?? "/";
  return clean
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function matchRoutePattern(pattern: string, requestPath: string): RouteMatch | undefined {
  const patSegs = splitPathSegments(pattern);
  const reqSegs = splitPathSegments(requestPath);
  if (patSegs.length !== reqSegs.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < patSegs.length; i += 1) {
    const p = patSegs[i]!;
    const r = reqSegs[i]!;
    if (p.startsWith(":")) {
      params[p.slice(1)] = decodeURIComponent(r);
    } else if (p !== r) {
      return undefined;
    }
  }
  return { pattern, params };
}

export function findMatchingRoute(
  method: HttpMethod,
  requestPath: string,
  routes: readonly RouteDefinition[] = REGISTERED_ROUTES,
): { route: RouteDefinition; match: RouteMatch } | undefined {
  for (const route of routes) {
    if (route.method !== method) continue;
    const match = matchRoutePattern(route.pattern, requestPath);
    if (match) return { route, match };
  }
  return undefined;
}

export function buildJsonResponse<T>(status: number, body: T, headers: Record<string, string> = {}): HttpResponse<T> {
  return {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body,
  };
}

export function buildNotFoundResponse(req: HttpRequest): HttpResponse {
  return buildJsonResponse(404, {
    error: "ROUTE_NOT_FOUND",
    message: \`No route for \${req.method} \${req.path}\`,
  });
}

export function buildMethodNotAllowedResponse(path: string, allowedMethods: readonly HttpMethod[]): HttpResponse {
  return buildJsonResponse(
    405,
    { error: "METHOD_NOT_ALLOWED", message: \`Method not allowed for \${path}\` },
    { Allow: allowedMethods.join(", ") },
  );
}

export function findAllowedMethods(
  requestPath: string,
  routes: readonly RouteDefinition[] = REGISTERED_ROUTES,
): HttpMethod[] {
  const methods = new Set<HttpMethod>();
  for (const route of routes) {
    if (matchRoutePattern(route.pattern, requestPath)) {
      methods.add(route.method);
    }
  }
  return [...methods].sort();
}

export function sanitizePathForLog(rawPath: string): string {
  const segs = splitPathSegments(rawPath);
  return "/" + segs.map((s) => (s.includes("_") ? ":id" : s)).join("/");
}

export function isPublicRoute(route: RouteDefinition): boolean {
  return route.public === true;
}

export function formatRouteTable(routes: readonly RouteDefinition[] = REGISTERED_ROUTES): string {
  return routes
    .map((r) => \`\${r.method.padEnd(6)} \${r.pattern.padEnd(24)} \${r.public ? "public" : "auth  "}  \${r.description}\`)
    .join("\\n");
}

export function buildHealthReport(
  invoices: InvoiceEngine,
  planner: CronPlanner,
  audit: AuditLogStore,
  nowMs: number,
): RouteHealthReport {
  const stats = planner.stats();
  return {
    status: stats.deadLetterCount > 5 ? "degraded" : "ok",
    invoices: invoices.listAll().length,
    jobs: stats.totalJobs,
    deadLetters: stats.deadLetterCount,
    auditEvents: audit.count(),
    tsMs: nowMs,
  };
}

export function mergeResponseHeaders(res: HttpResponse, extra: Record<string, string>): HttpResponse {
  return {
    ...res,
    headers: {
      ...res.headers,
      ...extra,
    },
  };
}

export function normalizeRequestPath(rawPath: string): string {
  const segs = splitPathSegments(rawPath);
  return segs.length === 0 ? "/" : \`/\${segs.join("/")}\`;
}

export function createEmptyMetrics(): RouterMetricsSnapshot {
  return {
    totalRequests: 0,
    statusCounts: {},
    rateLimitedCount: 0,
    routeHits: {},
  };
}

export function cloneMetrics(metrics: RouterMetricsSnapshot): RouterMetricsSnapshot {
  return {
    totalRequests: metrics.totalRequests,
    statusCounts: { ...metrics.statusCounts },
    rateLimitedCount: metrics.rateLimitedCount,
    routeHits: { ...metrics.routeHits },
  };
}

export function buildRateLimitExceededResponse(decision: RateLimitDecision): HttpResponse {
  return buildJsonResponse(429, {
    error: "RATE_LIMITED",
    message: "Rate limit exceeded",
    retryAfterMs: decision.retryAfterMs,
  });
}

export function summarizeStatusClass(status: number): "2xx" | "3xx" | "4xx" | "5xx" | "other" {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "other";
}

export function extractQueryFlag(req: HttpRequest, key: string): boolean {
  const raw = req.query?.[key];
  return raw === "1" || raw === "true" || raw === "yes";
}

export function parseRouteCatalog(routes: readonly RouteDefinition[] = REGISTERED_ROUTES): Record<string, RouteDefinition> {
  const out: Record<string, RouteDefinition> = {};
  for (const route of routes) {
    out[route.id] = route;
  }
  return out;
}

export function formatMetricsPrometheus(metrics: RouterMetricsSnapshot): string {
  const lines = [
    \`api_requests_total \${metrics.totalRequests}\`,
    \`api_rate_limited_total \${metrics.rateLimitedCount}\`,
  ];
  for (const [status, count] of Object.entries(metrics.statusCounts).sort()) {
    lines.push(\`api_responses_status{code="\${status}"} \${count}\`);
  }
  return lines.join("\\n");
}

export function getRouteDescription(routeId: string): string | undefined {
  return REGISTERED_ROUTES.find((r) => r.id === routeId)?.description;
}

export function countPublicRoutes(routes: readonly RouteDefinition[] = REGISTERED_ROUTES): number {
  return routes.filter((r) => r.public === true).length;
}

export function isInvoiceRoute(path: string): boolean {
  return normalizeRequestPath(path).startsWith("/invoices");
}

export function isJobRoute(path: string): boolean {
  return normalizeRequestPath(path).startsWith("/jobs");
}

export function buildAuditResponse(audit: AuditLogStore, limit = 50): HttpResponse {
  return buildJsonResponse(200, {
    items: audit.recent(limit),
    total: audit.count(),
  });
}

export function extractClientIdentifier(req: HttpRequest): string {
  return req.clientIp ?? getHeader(req.headers, "x-forwarded-for") ?? "anonymous";
}

export function isHealthProbePath(rawPath: string): boolean {
  const normalized = normalizeRequestPath(rawPath);
  return normalized === "/health" || normalized === "/ready";
}

export function normalizeHttpMethod(method: string): HttpMethod {
  const upper = method.trim().toUpperCase();
  if (upper === "GET" || upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE") {
    return upper;
  }
  return "GET";
}

export function buildCorsPreflightResponse(origin = "*"): HttpResponse {
  return {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Request-Id",
      "Access-Control-Max-Age": "600",
    },
    body: null,
  };
}

export function buildConflictResponse(message: string): HttpResponse {
  return buildJsonResponse(409, {
    error: "CONFLICT",
    message,
  });
}

export function buildVersionResponse(version = "1.4.0"): HttpResponse {
  return buildJsonResponse(200, {
    service: "acme-billing-core",
    version,
  });
}

export function parsePaginationParams(
  query: Record<string, string> | undefined,
  defaultLimit = 50,
  maxLimit = 200,
): { limit: number; offset: number } {
  const rawLimit = Number(query?.limit ?? defaultLimit);
  const rawOffset = Number(query?.offset ?? 0);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(maxLimit, Math.floor(rawLimit)))
    : defaultLimit;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  return { limit, offset };
}

export function computeErrorRate(metrics: RouterMetricsSnapshot): number {
  if (metrics.totalRequests <= 0) return 0;
  let errors = 0;
  for (const [status, count] of Object.entries(metrics.statusCounts)) {
    if (Number(status) >= 400) errors += count;
  }
  return Number((errors / metrics.totalRequests).toFixed(4));
}

export function summarizeRouteTraffic(
  metrics: RouterMetricsSnapshot,
  limit = 5,
): Array<{ routeId: string; hits: number }> {
  return Object.entries(metrics.routeHits)
    .map(([routeId, hits]) => ({ routeId, hits }))
    .sort((a, b) => b.hits - a.hits || a.routeId.localeCompare(b.routeId))
    .slice(0, Math.max(1, limit));
}

export function formatRouterDiagnostics(metrics: RouterMetricsSnapshot): string {
  const rate = (computeErrorRate(metrics) * 100).toFixed(1);
  const top = summarizeRouteTraffic(metrics, 3)
    .map((entry) => \`\${entry.routeId}=\${entry.hits}\`)
    .join(", ");
  return \`requests=\${metrics.totalRequests} limited=\${metrics.rateLimitedCount} errorRate=\${rate}% top=[\${top}]\`;
}

export function hasAuthorizationHeader(req: HttpRequest): boolean {
  return Boolean(getHeader(req.headers, "authorization")?.trim());
}

export function listAuthenticatedRoutes(
  routes: readonly RouteDefinition[] = REGISTERED_ROUTES,
): RouteDefinition[] {
  return routes.filter((route) => !route.public);
}

export function findRouteById(
  routeId: string,
  routes: readonly RouteDefinition[] = REGISTERED_ROUTES,
): RouteDefinition | undefined {
  return routes.find((route) => route.id === routeId);
}

export function matchAnyRoutePattern(
  requestPath: string,
  patterns: readonly string[],
): RouteMatch | undefined {
  for (const pattern of patterns) {
    const match = matchRoutePattern(pattern, requestPath);
    if (match) return match;
  }
  return undefined;
}

export function buildRateLimitSummary(decision: RateLimitDecision): string {
  const state = decision.allowed ? "allow" : "deny";
  return \`\${state} limit=\${decision.limit} remaining=\${decision.remaining} resetAt=\${decision.resetAtMs}\`;
}

export function formatAllowedHeader(methods: readonly HttpMethod[]): string {
  return [...new Set(methods)].sort().join(", ");
}

export class ApiRouter {
  private readonly invoices: InvoiceEngine;
  private readonly planner: CronPlanner;
  private readonly guard: SessionGuard;
  private readonly limiter: TokenBucketLimiter;
  private readonly audit: AuditLogStore;
  private readonly logger: StructuredLogger;
  private readonly clock: Clock;
  private readonly corsOrigin: string;
  private readonly metrics: RouterMetricsSnapshot = createEmptyMetrics();

  constructor(deps: RouterDependencies = {}) {
    this.audit = deps.auditLog ?? new AuditLogStore();
    this.invoices = deps.invoiceEngine ?? new InvoiceEngine(undefined, this.audit);
    this.planner = deps.cronPlanner ?? new CronPlanner(undefined, this.audit);
    this.guard = deps.sessionGuard ?? new SessionGuard("dev-secret", new UserRepository());
    this.limiter = deps.rateLimiter ?? new TokenBucketLimiter(DEFAULT_RATE_LIMIT_POLICY);
    this.logger = deps.logger ?? createLogger("api-router");
    this.clock = deps.clock ?? systemClock;
    this.corsOrigin = deps.corsOrigin ?? "*";
  }

  private recordMetric(routeId: string, status: number): void {
    this.metrics.totalRequests += 1;
    const statusKey = String(status);
    this.metrics.statusCounts[statusKey] = (this.metrics.statusCounts[statusKey] ?? 0) + 1;
    this.metrics.routeHits[routeId] = (this.metrics.routeHits[routeId] ?? 0) + 1;
  }

  getMetrics(): RouterMetricsSnapshot {
    return cloneMetrics(this.metrics);
  }

  listRoutes(): readonly RouteDefinition[] {
    return REGISTERED_ROUTES;
  }

  resetRateLimits(key?: string): void {
    this.limiter.reset(key);
  }

  private finalize(req: HttpRequest, res: HttpResponse, startMs: number): HttpResponse {
    return withTiming(withCors(withRequestId(req, res), this.corsOrigin), startMs, this.clock.nowMs());
  }

  dispatch(req: HttpRequest): HttpResponse {
    const startMs = this.clock.nowMs();
    const normalizedPath = normalizeRequestPath(req.path);
    const clientKey = createRateLimitKey(extractClientIdentifier(req), \`\${req.method}:\${normalizedPath}\`);
    const decision = this.limiter.consume(clientKey, startMs);

    if (!decision.allowed) {
      this.metrics.rateLimitedCount += 1;
      const limited = buildRateLimitExceededResponse(decision);
      this.recordMetric("rate_limited", limited.status);
      this.logger.warn("Request rate limited", { path: sanitizePathForLog(normalizedPath) });
      return this.finalize(req, limited, startMs);
    }

    const found = findMatchingRoute(req.method, normalizedPath);
    if (!found) {
      const allowed = findAllowedMethods(normalizedPath);
      const res =
        allowed.length > 0
          ? buildMethodNotAllowedResponse(normalizedPath, allowed)
          : buildNotFoundResponse(req);
      this.recordMetric("unmatched", res.status);
      return this.finalize(req, res, startMs);
    }

    const { route, match } = found;
    const res = withErrorBoundary(() => this.invokeRoute(route, match, req, startMs));
    this.recordMetric(route.id, res.status);
    return this.finalize(req, res, startMs);
  }

  private invokeRoute(
    route: RouteDefinition,
    match: RouteMatch,
    req: HttpRequest,
    nowMs: number,
  ): HttpResponse {
    if (route.id === "health") {
      return buildJsonResponse(200, buildHealthReport(this.invoices, this.planner, this.audit, nowMs));
    }
    if (route.id === "routes") {
      return buildJsonResponse(200, { routes: REGISTERED_ROUTES });
    }

    const authHeader = getHeader(req.headers, "authorization");

    if (route.id === "metrics") {
      this.guard.authorize(authHeader, "audit:read", nowMs);
      return buildJsonResponse(200, this.getMetrics());
    }
    if (route.id === "audit.recent") {
      this.guard.authorize(authHeader, "audit:read", nowMs);
      const limit = Number(req.query?.limit ?? 50);
      return buildAuditResponse(this.audit, Number.isFinite(limit) ? limit : 50);
    }
    if (route.id === "invoices.list") {
      this.guard.authorize(authHeader, "invoice:read", nowMs);
      return handleListInvoices(this.invoices);
    }
    if (route.id === "invoices.create") {
      const ctx = this.guard.authorize(authHeader, "invoice:write", nowMs);
      return handleCreateInvoice(this.invoices, req, ctx.userId);
    }
    if (route.id === "invoices.get") {
      this.guard.authorize(authHeader, "invoice:read", nowMs);
      return handleGetInvoice(this.invoices, match.params.id ?? "");
    }
    if (route.id === "invoices.credit") {
      const ctx = this.guard.authorize(authHeader, "invoice:credit", nowMs);
      return handleApplyCredit(this.invoices, match.params.id ?? "", req, ctx.userId);
    }
    if (route.id === "invoices.summary") {
      this.guard.authorize(authHeader, "invoice:read", nowMs);
      return handleInvoiceSummary(this.invoices, match.params.id ?? "");
    }
    if (route.id === "jobs.list") {
      this.guard.authorize(authHeader, "job:read", nowMs);
      return handleListJobs(this.planner);
    }
    if (route.id === "jobs.create") {
      this.guard.authorize(authHeader, "job:write", nowMs);
      return handleRegisterJob(this.planner, req, nowMs);
    }
    if (route.id === "jobs.fail") {
      this.guard.authorize(authHeader, "job:write", nowMs);
      return handleTriggerFailure(this.planner, match.params.id ?? "", req, nowMs);
    }
    if (route.id === "jobs.tick") {
      this.guard.authorize(authHeader, "job:write", nowMs);
      return handlePlannerTick(this.planner, nowMs);
    }

    return buildNotFoundResponse(req);
  }
}
`;

// --- tests/app.test.ts ---

const APP_TEST = `import { describe, expect, test } from "bun:test";
import { signToken } from "../src/auth/token-codec.ts";
import { SessionGuard } from "../src/auth/session-guard.ts";
import { applyCreditNote, createInvoice, InvoiceEngine } from "../src/billing/invoice-engine.ts";
import { formatBillingSummary } from "../src/billing/summary-format.ts";
import { applyCadenceDiscount, computeTaxCents } from "../src/billing/tax-rules.ts";
import { computeRetryDelay, DEFAULT_RETRY_POLICY } from "../src/scheduler/backoff.ts";
import { CronPlanner } from "../src/scheduler/cron-planner.ts";
import { AuditLogStore } from "../src/storage/audit-log.ts";
import { UserRepository } from "../src/storage/user-repo.ts";
import { TokenBucketLimiter } from "../src/api/rate-limiter.ts";
import { ApiRouter } from "../src/api/router.ts";
import { createFixedClock } from "../src/utils/time.ts";

describe("acme-billing-core baseline", () => {
  test("tax rules compute monthly and annual cadence pricing", () => {
    expect(applyCadenceDiscount(10_000, "monthly")).toBe(10_000);
    expect(applyCadenceDiscount(10_000, "annual")).toBe(8_500);
    expect(computeTaxCents(10_000, "US-CA")).toBe(825);
  });

  test("invoice creation and single whole-dollar credit note", () => {
    const inv = createInvoice({
      customerId: "cust_1",
      region: "US-OR",
      cadence: "monthly",
      lines: [{ sku: "pro", description: "Pro Plan", quantity: 1, unitPriceCents: 10_000 }],
      issuedAtMs: 1_700_000_000_000,
    });
    expect(inv.totalCents).toBe(10_000);
    const credited = applyCreditNote(inv, { reason: "goodwill", amountCents: 2_500 });
    expect(credited.invoice.creditedCents).toBe(2_500);
    expect(credited.invoice.status).toBe("partial_credit");
    const text = formatBillingSummary(credited.invoice);
    expect(text).toContain("Monthly (1 mo, 0% off)");
  });

  test("backoff computes nominal retry delay within maxDelayMs", () => {
    expect(computeRetryDelay(1, DEFAULT_RETRY_POLICY, 0)).toBe(1_000);
    expect(computeRetryDelay(2, DEFAULT_RETRY_POLICY, 0)).toBe(2_000);
  });

  test("cron planner registers job and schedules retries inside window", () => {
    const planner = new CronPlanner();
    const job = planner.register({ name: "sync", cron: "*/5 * * * *", nowMs: 10_000 });
    const plan = planner.recordFailure(job.id, "timeout", 20_000, 0);
    expect(plan.exhausted).toBe(false);
    expect(plan.nextAttempt).toBe(1);
  });

  test("router authenticates requests and enforces basic rate limits", () => {
    const clock = createFixedClock(1_700_000_000_000);
    const users = new UserRepository();
    users.save({
      id: "u1",
      email: "admin@example.com",
      role: "admin",
      passwordHash: "salt$deadbeef",
      active: true,
    });
    const guard = new SessionGuard("secret", users);
    const token = signToken({ sub: "u1", role: "admin", expMs: clock.nowMs() + 60_000 }, "secret");
    const router = new ApiRouter({
      sessionGuard: guard,
      invoiceEngine: new InvoiceEngine(undefined, new AuditLogStore()),
      rateLimiter: new TokenBucketLimiter({ limit: 2, windowMs: 10_000 }),
      clock,
    });

    const first = router.dispatch({
      method: "GET",
      path: "/invoices",
      headers: { Authorization: \`Bearer \${token}\` },
      clientIp: "10.0.0.1",
    });
    expect(first.status).toBe(200);

    const second = router.dispatch({
      method: "GET",
      path: "/invoices",
      headers: { Authorization: \`Bearer \${token}\` },
      clientIp: "10.0.0.1",
    });
    expect(second.status).toBe(200);

    const third = router.dispatch({
      method: "GET",
      path: "/invoices",
      headers: { Authorization: \`Bearer \${token}\` },
      clientIp: "10.0.0.1",
    });
    expect(third.status).toBe(429);
  });
});
`;

// ---------------------------------------------------------------------------
// Complete file map
// ---------------------------------------------------------------------------

const INITIAL_FILES: Record<string, string> = {
  "package.json": PACKAGE_JSON,
  "tsconfig.json": TSCONFIG_JSON,
  "README.md": README_MD,
  // src/utils (5)
  "src/utils/errors.ts": UTILS_ERRORS,
  "src/utils/logger.ts": UTILS_LOGGER,
  "src/utils/currency.ts": UTILS_CURRENCY,
  "src/utils/crypto-hash.ts": UTILS_CRYPTO,
  "src/utils/time.ts": UTILS_TIME,
  // src/storage (5)
  "src/storage/kv-store.ts": STORAGE_KV,
  "src/storage/audit-log.ts": STORAGE_AUDIT,
  "src/storage/invoice-repo.ts": STORAGE_INVOICE_REPO,
  "src/storage/job-repo.ts": STORAGE_JOB_REPO,
  "src/storage/user-repo.ts": STORAGE_USER_REPO,
  // src/auth (5)
  "src/auth/token-codec.ts": AUTH_TOKEN_CODEC,
  "src/auth/permissions.ts": AUTH_PERMISSIONS,
  "src/auth/password-policy.ts": AUTH_PASSWORD,
  "src/auth/api-key.ts": AUTH_API_KEY,
  "src/auth/session-guard.ts": AUTH_SESSION_GUARD,
  // src/billing (5)
  "src/billing/tax-rules.ts": BILLING_TAX_RULES_V1,
  "src/billing/discount-ledger.ts": BILLING_DISCOUNT_LEDGER,
  "src/billing/proration.ts": BILLING_PRORATION,
  "src/billing/summary-format.ts": BILLING_SUMMARY_FORMAT,
  "src/billing/invoice-engine.ts": BILLING_INVOICE_ENGINE,
  // src/scheduler (5)
  "src/scheduler/backoff.ts": SCHEDULER_BACKOFF_V1,
  "src/scheduler/cron-expr.ts": SCHEDULER_CRON_EXPR,
  "src/scheduler/job-queue.ts": SCHEDULER_JOB_QUEUE,
  "src/scheduler/dead-letter.ts": SCHEDULER_DEAD_LETTER,
  "src/scheduler/cron-planner.ts": SCHEDULER_CRON_PLANNER,
  // src/api (6)
  "src/api/http-types.ts": API_HTTP_TYPES,
  "src/api/rate-limiter.ts": API_RATE_LIMITER,
  "src/api/middleware.ts": API_MIDDLEWARE,
  "src/api/billing-handlers.ts": API_BILLING_HANDLERS,
  "src/api/scheduler-handlers.ts": API_SCHEDULER_HANDLERS,
  "src/api/router.ts": API_ROUTER,
  // tests (1)
  "tests/app.test.ts": APP_TEST,
};

// ---------------------------------------------------------------------------
// Historical co-change commit helpers (earlier versions replaced by final)
// ---------------------------------------------------------------------------

function writeRepoFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function runGit(rootDir: string, args: string[], envExtra: Record<string, string> = {}): void {
  execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd: rootDir,
      stdio: "pipe",
      env: {
        ...process.env,
        ...envExtra,
      },
    },
  );
}

function commitBatch(
  rootDir: string,
  message: string,
  isoDate: string,
  paths: readonly string[],
): void {
  runGit(rootDir, ["add", "--", ...paths]);
  runGit(
    rootDir,
    ["commit", "--no-verify", "-m", message],
    {
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    },
  );
}

export function createNavBenchRepo(rootDir: string): NavBenchRepoInfo {
  rmSync(rootDir, { recursive: true, force: true });
  mkdirSync(rootDir, { recursive: true });

  runGit(rootDir, ["init"]);
  runGit(rootDir, ["config", "user.name", "Nav Bench"]);
  runGit(rootDir, ["config", "user.email", "nav-bench@example.com"]);
  runGit(rootDir, ["config", "core.hooksPath", "/dev/null"]);

  // Write initial base files
  const baseFiles: Record<string, string> = {
    ...INITIAL_FILES,
    // Start billing without annual discount / summary tweak so later co-change commits show real history
    "src/billing/tax-rules.ts": BILLING_TAX_RULES_V1.replace(
      'annual: { cadence: "annual", months: 12, discountBps: 1500 },',
      'annual: { cadence: "annual", months: 12, discountBps: 1000 },',
    ),
    "src/billing/summary-format.ts": BILLING_SUMMARY_FORMAT.replace(
      'annual: "Annual (12 mo, 15% off)",',
      'annual: "Annual (12 mo, 10% off)",',
    ),
    "src/billing/invoice-engine.ts": BILLING_INVOICE_ENGINE.replace(
      "  monthly: 30,\n  annual: 60,",
      "  monthly: 15,\n  annual: 45,",
    ),
    "src/scheduler/backoff.ts": SCHEDULER_BACKOFF_V1.replace("jitterRatio: 0.25,", "jitterRatio: 0.2,"),
    "src/scheduler/cron-planner.ts": SCHEDULER_CRON_PLANNER.replace(
      "priority: input.priority ?? 1,",
      "priority: input.priority ?? 0,",
    ),
    "src/api/rate-limiter.ts": API_RATE_LIMITER.replace(
      "// TODO: support burstCapacity refill and expose formatRateLimitHeaders(decision)",
      "// Fixed-window counter baseline",
    ),
    "src/api/router.ts": API_ROUTER.replace("limit: 60,", "limit: 30,"),
  };

  for (const [relPath, content] of Object.entries(baseFiles)) {
    writeRepoFile(rootDir, relPath, content);
  }

  let commits = 0;
  const doCommit = (msg: string, date: string, files: readonly string[]) => {
    commitBatch(rootDir, msg, date, files);
    commits += 1;
  };

  // 1-6: Initial module layout commits
  doCommit("chore: initialize project config and utility helpers", "2026-10-01T09:00:00Z", [
    "package.json",
    "tsconfig.json",
    "README.md",
    "src/utils/errors.ts",
    "src/utils/logger.ts",
    "src/utils/currency.ts",
    "src/utils/crypto-hash.ts",
    "src/utils/time.ts",
  ]);
  doCommit("feat(storage): add in-memory store and repositories", "2026-10-02T09:00:00Z", [
    "src/storage/kv-store.ts",
    "src/storage/audit-log.ts",
    "src/storage/invoice-repo.ts",
    "src/storage/job-repo.ts",
    "src/storage/user-repo.ts",
  ]);
  doCommit("feat(auth): add token codec, permissions, and session guard", "2026-10-03T09:00:00Z", [
    "src/auth/token-codec.ts",
    "src/auth/permissions.ts",
    "src/auth/password-policy.ts",
    "src/auth/api-key.ts",
    "src/auth/session-guard.ts",
  ]);
  doCommit("feat(billing): add tax rules, discounts, proration, and invoice engine", "2026-10-04T09:00:00Z", [
    "src/billing/tax-rules.ts",
    "src/billing/discount-ledger.ts",
    "src/billing/proration.ts",
    "src/billing/summary-format.ts",
    "src/billing/invoice-engine.ts",
  ]);
  doCommit("feat(scheduler): add backoff policy, queue, dead-letter, and planner", "2026-10-05T09:00:00Z", [
    "src/scheduler/backoff.ts",
    "src/scheduler/cron-expr.ts",
    "src/scheduler/job-queue.ts",
    "src/scheduler/dead-letter.ts",
    "src/scheduler/cron-planner.ts",
  ]);
  doCommit("feat(api): add router, middleware, rate limiter, and baseline tests", "2026-10-06T09:00:00Z", [
    "src/api/http-types.ts",
    "src/api/rate-limiter.ts",
    "src/api/middleware.ts",
    "src/api/billing-handlers.ts",
    "src/api/scheduler-handlers.ts",
    "src/api/router.ts",
    "tests/app.test.ts",
  ]);

  // 7-8: Billing co-change commits (tax-rules + invoice-engine + summary-format)
  writeRepoFile(
    rootDir,
    "src/billing/tax-rules.ts",
    BILLING_TAX_RULES_V1.replace(
      'annual: { cadence: "annual", months: 12, discountBps: 1500 },',
      'annual: { cadence: "annual", months: 12, discountBps: 1200 },',
    ),
  );
  writeRepoFile(
    rootDir,
    "src/billing/summary-format.ts",
    BILLING_SUMMARY_FORMAT.replace(
      'annual: "Annual (12 mo, 15% off)",',
      'annual: "Annual (12 mo, 12% off)",',
    ),
  );
  writeRepoFile(
    rootDir,
    "src/billing/invoice-engine.ts",
    BILLING_INVOICE_ENGINE.replace(
      "  monthly: 30,\n  annual: 60,",
      "  monthly: 20,\n  annual: 50,",
    ),
  );
  doCommit("fix(billing): align annual cadence discount and invoice terms", "2026-10-10T11:30:00Z", [
    "src/billing/tax-rules.ts",
    "src/billing/invoice-engine.ts",
    "src/billing/summary-format.ts",
  ]);

  writeRepoFile(rootDir, "src/billing/tax-rules.ts", BILLING_TAX_RULES_V1);
  writeRepoFile(rootDir, "src/billing/summary-format.ts", BILLING_SUMMARY_FORMAT);
  writeRepoFile(rootDir, "src/billing/invoice-engine.ts", BILLING_INVOICE_ENGINE);
  doCommit("feat(billing): update annual discount tier to 15% across billing pipeline", "2026-10-14T14:00:00Z", [
    "src/billing/tax-rules.ts",
    "src/billing/invoice-engine.ts",
    "src/billing/summary-format.ts",
  ]);

  // 9-10: Scheduler co-change commits (backoff + cron-planner)
  writeRepoFile(
    rootDir,
    "src/scheduler/backoff.ts",
    SCHEDULER_BACKOFF_V1.replace("jitterRatio: 0.25,", "jitterRatio: 0.22,"),
  );
  writeRepoFile(
    rootDir,
    "src/scheduler/cron-planner.ts",
    SCHEDULER_CRON_PLANNER.replace(
      "priority: input.priority ?? 1,",
      "priority: input.priority ?? 2,",
    ),
  );
  doCommit("fix(scheduler): tune default retry jitter and job priority", "2026-10-18T10:15:00Z", [
    "src/scheduler/backoff.ts",
    "src/scheduler/cron-planner.ts",
  ]);

  writeRepoFile(rootDir, "src/scheduler/backoff.ts", SCHEDULER_BACKOFF_V1);
  writeRepoFile(rootDir, "src/scheduler/cron-planner.ts", SCHEDULER_CRON_PLANNER);
  doCommit("fix(scheduler): finalize retry backoff defaults and planner priority", "2026-10-21T16:45:00Z", [
    "src/scheduler/backoff.ts",
    "src/scheduler/cron-planner.ts",
  ]);

  // 11: API co-change commit (rate-limiter + router)
  writeRepoFile(rootDir, "src/api/rate-limiter.ts", API_RATE_LIMITER);
  writeRepoFile(rootDir, "src/api/router.ts", API_ROUTER);
  doCommit("chore(api): raise default router rate limit and note burst TODO", "2026-10-25T13:20:00Z", [
    "src/api/rate-limiter.ts",
    "src/api/router.ts",
  ]);

  const allPaths = Object.keys(INITIAL_FILES);
  const sourcePaths = allPaths.filter((p) => p.endsWith(".ts"));
  const largeFiles: NavBenchLargeFileInfo[] = [];
  for (const relPath of allPaths) {
    if (!relPath.endsWith(".ts")) continue;
    const lines = INITIAL_FILES[relPath]!.split("\n").length;
    if (lines >= 500) {
      largeFiles.push({ path: relPath, lines });
    }
  }

  return {
    rootDir,
    fileCount: allPaths.length,
    sourceFileCount: sourcePaths.length,
    largeFiles: largeFiles.sort((a, b) => b.lines - a.lines),
    commits,
  };
}

// ---------------------------------------------------------------------------
// Exact ground-truth line locator (derived from generated source strings)
// ---------------------------------------------------------------------------

function stripNonCode(line: string): string {
  // Strip single-line comments and quoted/template literals for accurate brace counting
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (inSingle) {
      if (ch === "\\") i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "\\") i += 1;
      else if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }
    out += ch;
  }
  return out;
}

function locateSymbol(relPath: string, symbol: string, declRegex: RegExp): NavBenchTargetLocation {
  const content = INITIAL_FILES[relPath];
  if (!content) {
    throw new Error(`Unknown fixture file: ${relPath}`);
  }
  const lines = content.split("\n");
  let startLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (declRegex.test(lines[i]!)) {
      startLine = i + 1;
      break;
    }
  }
  if (startLine === -1) {
    throw new Error(`Could not locate symbol '${symbol}' in ${relPath}`);
  }
  const declLine = lines[startLine - 1]!;
  const isParenCallable = /^(?:export\s+)?(?:async\s+)?function\s+|^\s+(?:async\s+)?[a-zA-Z_]\w*\s*\(/.test(declLine);

  let parenDepth = 0;
  let seenParenOpen = false;
  let inBody = !isParenCallable;
  let typeBraceDepth = 0;
  let bodyDepth = 0;
  let endLine = startLine;

  for (let i = startLine - 1; i < lines.length; i += 1) {
    const code = stripNonCode(lines[i]!);
    for (let j = 0; j < code.length; j += 1) {
      const ch = code[j]!;
      if (!inBody) {
        if (isParenCallable) {
          if (!seenParenOpen) {
            if (ch === "(") {
              seenParenOpen = true;
              parenDepth = 1;
            }
          } else if (parenDepth > 0) {
            if (ch === "(") parenDepth += 1;
            else if (ch === ")") parenDepth -= 1;
          } else if (ch === "<") {
            typeBraceDepth += 1;
          } else if (ch === ">" && typeBraceDepth > 0) {
            typeBraceDepth -= 1;
          } else if (ch === "{") {
            // Check whether this `{` starts a return-type literal (`): {`) or the body.
            const prevNonSpace = code.slice(0, j).trimEnd().slice(-1);
            if (typeBraceDepth > 0) {
              typeBraceDepth += 1;
            } else if (prevNonSpace === ":" || prevNonSpace === "|" || prevNonSpace === "&") {
              typeBraceDepth += 1;
            } else {
              inBody = true;
              bodyDepth = 1;
            }
          } else if (ch === "}" && typeBraceDepth > 0) {
            typeBraceDepth -= 1;
          }
        } else if (ch === "{") {
          inBody = true;
          bodyDepth = 1;
        }
      } else {
        if (ch === "{") bodyDepth += 1;
        else if (ch === "}") bodyDepth -= 1;
      }
    }
    endLine = i + 1;
    if (inBody && bodyDepth === 0) break;
  }
  return { file: relPath, symbol, line: startLine, endLine };
}

// ---------------------------------------------------------------------------
// Hidden verification runner (never exposed to benchmarked agents)
// ---------------------------------------------------------------------------

function resolveBunExecutable(): string {
  return process.versions.bun ? process.execPath : "bun";
}

async function runExistingSuiteAndHiddenCheck(
  repoDir: string,
  hiddenScript: string,
): Promise<NavBenchVerifyResult> {
  const bunBin = resolveBunExecutable();
  try {
    await execFileAsync(bunBin, ["test"], {
      cwd: repoDir,
      timeout: 15_000,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim() || e.message || "bun test failed";
    return { passed: false, details: `Baseline tests failed:\n${output}` };
  }

  try {
    const { stdout } = await execFileAsync(process.execPath, ["-e", hiddenScript, repoDir], {
      cwd: repoDir,
      timeout: 15_000,
    });
    return { passed: true, details: stdout.trim() || "Hidden verification passed" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = `${e.stderr ?? ""}\n${e.stdout ?? ""}`.trim() || e.message || "Hidden check failed";
    return { passed: false, details: `Hidden verification failed:\n${output}` };
  }
}

function hiddenImportPrelude(files: readonly string[]): string {
  const lines = [
    `import path from "node:path";`,
    `import { pathToFileURL } from "node:url";`,
    `const root = process.argv[1];`,
    `const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);`,
    `const assertEq = (label, actual, expected) => {`,
    `  if (actual !== expected) {`,
    `    console.error(\`FAIL \${label}: expected \${JSON.stringify(expected)}, got \${JSON.stringify(actual)}\`);`,
    `    process.exit(1);`,
    `  }`,
    `};`,
  ];
  for (const [idx, rel] of files.entries()) {
    lines.push(`const mod${idx} = await load(${JSON.stringify(rel)});`);
  }
  return lines.join("\n");
}

const T1_HIDDEN_SCRIPT = `${hiddenImportPrelude(["src/billing/invoice-engine.ts"])}
const { createInvoice, applyCreditNote } = mod0;

// Case 1: prorated credit uses Math.round (not Math.floor)
const inv1 = createInvoice({
  customerId: "c1",
  region: "US-OR",
  lines: [{ sku: "plan", description: "Plan", quantity: 1, unitPriceCents: 1000 }],
  issuedAtMs: 1_700_000_000_000,
});
const c1 = applyCreditNote(inv1, { reason: "prorate-round", amountCents: 101 }, { prorateRatio: 0.5 });
assertEq("rounded prorated requestedCents", c1.creditNote.requestedCents, 51);
assertEq("rounded prorated appliedCents", c1.creditNote.appliedCents, 51);
assertEq("inv1 creditedCents", c1.invoice.creditedCents, 51);
assertEq("inv1 status partial_credit", c1.invoice.status, "partial_credit");

// Case 2: cumulative credits must be capped at remaining balance (totalCents - creditedCents)
const inv2 = createInvoice({
  customerId: "c2",
  region: "US-CA",
  lines: [{ sku: "seat", description: "Seat", quantity: 1, unitPriceCents: 10_000 }],
  issuedAtMs: 1_700_000_000_000,
});
const firstTotal = inv2.totalCents; // 10825
const step1 = applyCreditNote(inv2, { reason: "partial", amountCents: 7_000 });
assertEq("step1 applied", step1.creditNote.appliedCents, 7_000);
assertEq("step1 creditedCents", step1.invoice.creditedCents, 7_000);
assertEq("step1 status", step1.invoice.status, "partial_credit");

const step2 = applyCreditNote(step1.invoice, { reason: "over-credit", amountCents: 7_000 });
const expectedRemaining = firstTotal - 7_000;
assertEq("step2 capped at remaining", step2.creditNote.appliedCents, expectedRemaining);
assertEq("step2 total credited equals totalCents", step2.invoice.creditedCents, firstTotal);
assertEq("step2 status credited", step2.invoice.status, "credited");

// Case 3: further credit on already-credited invoice applies 0
const step3 = applyCreditNote(step2.invoice, { reason: "duplicate", amountCents: 500 });
assertEq("step3 applied 0", step3.creditNote.appliedCents, 0);
assertEq("step3 credited unchanged", step3.invoice.creditedCents, firstTotal);
assertEq("step3 status stays credited", step3.invoice.status, "credited");

// Case 4: prorateRatio > 1 clamped to 1, tax adjustment proportional
const inv4 = createInvoice({
  customerId: "c4",
  region: "US-CA",
  lines: [{ sku: "pro", description: "Pro", quantity: 1, unitPriceCents: 5_000 }],
  issuedAtMs: 1_700_000_000_000,
});
const c4 = applyCreditNote(inv4, { reason: "full-clamped", amountCents: inv4.totalCents }, { prorateRatio: 1.5 });
assertEq("clamped ratio applied", c4.creditNote.appliedCents, inv4.totalCents);
assertEq("full credit tax adjustment", c4.creditNote.taxAdjustmentCents, inv4.taxCents);
assertEq("full credit status", c4.invoice.status, "credited");

console.log("T1 OK");
`;

const T2_HIDDEN_SCRIPT = `${hiddenImportPrelude([
  "src/billing/tax-rules.ts",
  "src/billing/invoice-engine.ts",
  "src/billing/summary-format.ts",
])}
const { isValidCadence, getCadenceRule, getCadenceMonths, getCadenceDiscountRate, applyCadenceDiscount } = mod0;
const { calculateSubscriptionTotal, computeRecurringSchedule, createInvoice } = mod1;
const { formatCadenceLabel, formatBillingSummary } = mod2;

assertEq("isValidCadence quarterly", isValidCadence("quarterly"), true);
const rule = getCadenceRule("quarterly");
assertEq("quarterly months", rule.months, 3);
assertEq("quarterly discountBps", rule.discountBps, 800);
assertEq("getCadenceMonths quarterly", getCadenceMonths("quarterly"), 3);
assertEq("getCadenceDiscountRate quarterly", getCadenceDiscountRate("quarterly"), 0.08);
assertEq("applyCadenceDiscount quarterly", applyCadenceDiscount(10_000, "quarterly"), 9_200);

const sub = calculateSubscriptionTotal(10_000, "quarterly", "US-OR");
assertEq("subscription undiscounted", sub.undiscountedCents, 30_000);
assertEq("subscription discounted", sub.discountedCents, 27_600);
assertEq("subscription discount", sub.discountCents, 2_400);
assertEq("subscription total", sub.totalCents, 27_600);

const sched = computeRecurringSchedule(10_000, "quarterly", "US-OR", Date.UTC(2026, 0, 1), 2);
assertEq("schedule len", sched.length, 2);
assertEq("schedule p0 end iso", sched[0].periodEndIso, "2026-04-01");
assertEq("schedule p1 end iso", sched[1].periodEndIso, "2026-07-01");

const inv = createInvoice({
  customerId: "c_q",
  region: "US-OR",
  cadence: "quarterly",
  lines: [{ sku: "team", description: "Team Seat", quantity: 1, unitPriceCents: 10_000 }],
  issuedAtMs: Date.UTC(2026, 0, 1),
});
assertEq("invoice cadence", inv.cadence, "quarterly");
assertEq("invoice discountCents", inv.discountCents, 800);
assertEq("invoice totalCents", inv.totalCents, 9_200);
assertEq("invoice quarterly default terms 45d", Math.round((inv.dueAtMs - inv.issuedAtMs) / 86_400_000), 45);

assertEq("formatCadenceLabel quarterly", formatCadenceLabel("quarterly"), "Quarterly (3 mo, 8% off)");
const summary = formatBillingSummary(inv);
if (!summary.includes("Quarterly (3 mo, 8% off)")) {
  console.error("FAIL summary missing quarterly label:\\n" + summary);
  process.exit(1);
}
console.log("T2 OK");
`;

const T3_HIDDEN_SCRIPT = `${hiddenImportPrelude([
  "src/scheduler/backoff.ts",
  "src/scheduler/cron-planner.ts",
])}
const { computeRetryDelay, DEFAULT_RETRY_POLICY } = mod0;
const { scheduleNextRetry, CronPlanner } = mod1;

const policy = { ...DEFAULT_RETRY_POLICY, baseDelayMs: 500, maxDelayMs: 2_000, multiplier: 2, jitterRatio: 0.5, maxAttempts: 3, resetWindowMs: 60_000 };

// attempt === 0 must start at baseDelayMs (not baseDelayMs * multiplier)
assertEq("attempt 0 no jitter", computeRetryDelay(0, policy, 0), 500);
assertEq("attempt 1 no jitter", computeRetryDelay(1, policy, 0), 1_000);
assertEq("attempt 2 no jitter", computeRetryDelay(2, policy, 0), 2_000);

// jitter must never exceed maxDelayMs, and jitterRandom must be clamped to [0, 1]
assertEq("attempt 2 high jitter capped", computeRetryDelay(2, policy, 1), 2_000);
assertEq("attempt 2 over-1 jitter capped", computeRetryDelay(2, policy, 5), 2_000);
assertEq("attempt 0 negative jitter clamped", computeRetryDelay(0, policy, -2), 500);

// resetWindowMs elapsed resets attempt to 0 -> delay based on 0, nextAttempt = 1
const planReset = scheduleNextRetry(
  { id: "j1", attempts: 3, lastAttemptMs: 10_000, policy },
  75_000,
  0,
);
assertEq("resetWindow triggered", planReset.resetWindowTriggered, true);
assertEq("resetWindow not exhausted", planReset.exhausted, false);
assertEq("resetWindow attemptUsed", planReset.attemptUsed, 0);
assertEq("resetWindow nextAttempt", planReset.nextAttempt, 1);
assertEq("resetWindow delayMs", planReset.delayMs, 500);

// CronPlanner integration
const planner = new CronPlanner();
const job = planner.register({ name: "billing-sync", cron: "*/5 * * * *", policy, nowMs: 1_000 });
const p0 = planner.recordFailure(job.id, "e1", 2_000, 0);
assertEq("planner first fail delay", p0.delayMs, 500);
assertEq("planner first fail nextAttempt", p0.nextAttempt, 1);
planner.recordFailure(job.id, "e2", 3_000, 0);
planner.recordFailure(job.id, "e3", 4_000, 1);
// After resetWindowMs passes, next failure resets to attempt 0
const pReset = planner.recordFailure(job.id, "e4", 100_000, 0);
assertEq("planner reset triggered", pReset.resetWindowTriggered, true);
assertEq("planner reset exhausted", pReset.exhausted, false);
assertEq("planner reset nextAttempt", pReset.nextAttempt, 1);
assertEq("planner reset delay", pReset.delayMs, 500);

console.log("T3 OK");
`;

const T4_HIDDEN_SCRIPT = `${hiddenImportPrelude([
  "src/api/rate-limiter.ts",
  "src/api/router.ts",
  "src/utils/time.ts",
])}
const { TokenBucketLimiter, formatRateLimitHeaders } = mod0;
const { ApiRouter } = mod1;
const { createFixedClock } = mod2;

if (typeof formatRateLimitHeaders !== "function") {
  console.error("FAIL formatRateLimitHeaders is not exported from src/api/rate-limiter.ts");
  process.exit(1);
}

// Token bucket burst + continuous refill
const limiter = new TokenBucketLimiter({ limit: 2, windowMs: 10_000, burstCapacity: 4 });
const d1 = limiter.consume("ip1", 100_000);
assertEq("d1 allowed", d1.allowed, true);
assertEq("d1 remaining", d1.remaining, 3);
const d2 = limiter.consume("ip1", 100_000);
const d3 = limiter.consume("ip1", 100_000);
const d4 = limiter.consume("ip1", 100_000);
assertEq("d4 burst allowed", d4.allowed, true);
assertEq("d4 remaining", d4.remaining, 0);
const d5 = limiter.consume("ip1", 100_000);
assertEq("d5 rejected", d5.allowed, false);
if (!(d5.retryAfterMs > 0)) {
  console.error("FAIL d5 retryAfterMs should be > 0, got " + d5.retryAfterMs);
  process.exit(1);
}

// After half a window (5s), 1 token refills (limit 2 / 10s = 0.2 tok/s -> 1 tok in 5s)
const d6 = limiter.consume("ip1", 105_000);
assertEq("d6 refilled allowed", d6.allowed, true);
assertEq("d6 refilled remaining", d6.remaining, 0);

// Header formatting
const allowedHeaders = formatRateLimitHeaders(d1);
assertEq("allowed limit header", allowedHeaders["X-RateLimit-Limit"], "2");
assertEq("allowed remaining header", allowedHeaders["X-RateLimit-Remaining"], "3");
assertEq("allowed reset header", allowedHeaders["X-RateLimit-Reset"], String(Math.ceil(d1.resetAtMs / 1000)));
if ("Retry-After" in allowedHeaders) {
  console.error("FAIL allowed response must not include Retry-After header");
  process.exit(1);
}

const deniedHeaders = formatRateLimitHeaders(d5);
assertEq("denied limit header", deniedHeaders["X-RateLimit-Limit"], "2");
assertEq("denied remaining header", deniedHeaders["X-RateLimit-Remaining"], "0");
assertEq("denied retry-after header", deniedHeaders["Retry-After"], String(Math.max(1, Math.ceil(d5.retryAfterMs / 1000))));

// Router wiring: headers present on BOTH 200 and 429 responses
const clock = createFixedClock(200_000);
const router = new ApiRouter({
  rateLimiter: new TokenBucketLimiter({ limit: 1, windowMs: 10_000, burstCapacity: 2 }),
  clock,
});
const r1 = router.dispatch({ method: "GET", path: "/health", headers: {}, clientIp: "1.2.3.4" });
assertEq("r1 status", r1.status, 200);
assertEq("r1 X-RateLimit-Limit", r1.headers["X-RateLimit-Limit"], "1");
assertEq("r1 X-RateLimit-Remaining", r1.headers["X-RateLimit-Remaining"], "1");
const r2 = router.dispatch({ method: "GET", path: "/health", headers: {}, clientIp: "1.2.3.4" });
assertEq("r2 burst status", r2.status, 200);
assertEq("r2 X-RateLimit-Remaining", r2.headers["X-RateLimit-Remaining"], "0");
const r3 = router.dispatch({ method: "GET", path: "/health", headers: {}, clientIp: "1.2.3.4" });
assertEq("r3 status 429", r3.status, 429);
assertEq("r3 X-RateLimit-Limit", r3.headers["X-RateLimit-Limit"], "1");
assertEq("r3 X-RateLimit-Remaining", r3.headers["X-RateLimit-Remaining"], "0");
if (!r3.headers["Retry-After"]) {
  console.error("FAIL r3 429 response missing Retry-After header");
  process.exit(1);
}

console.log("T4 OK");
`;

// ---------------------------------------------------------------------------
// Benchmark task definitions
// ---------------------------------------------------------------------------

export const NAV_BENCH_TASKS: readonly NavBenchTask[] = [
  {
    id: "T1-deep-bug",
    title: "Fix credit note proration rounding and cumulative balance cap",
    prompt:
      "There is an edge-case bug in credit note application on invoices: prorated credit amounts are being truncated with floor instead of rounded to the nearest cent with Math.round, and applying multiple credit notes allows cumulative creditedCents to exceed the invoice totalCents because the cap checks totalCents instead of the remaining balance (totalCents - creditedCents). Fix applyCreditNote so it rounds prorated amounts with Math.round, caps applied credits at the remaining refundable balance, updates status to 'credited' when fully credited (or 'partial_credit' when positive credit is applied below total), and keeps all existing billing tests passing.",
    targetFiles: ["src/billing/invoice-engine.ts"],
    targetSymbols: ["applyCreditNote"],
    targetLocations: [
      locateSymbol(
        "src/billing/invoice-engine.ts",
        "applyCreditNote",
        /^export function applyCreditNote\(/,
      ),
    ],
    verify: (repoDir) => runExistingSuiteAndHiddenCheck(repoDir, T1_HIDDEN_SCRIPT),
  },
  {
    id: "T2-cochange-feature",
    title: "Add quarterly billing cadence and discount tier",
    prompt:
      "Add support for a new 'quarterly' billing cadence across the billing pipeline. A quarterly cadence spans 3 months, applies an 8% discount (800 bps) between monthly (1 mo, 0% off) and annual (12 mo, 15% off), and uses 45-day default payment terms (monthly: 30, annual: 60). Ensure cadence validation, discount calculation, invoice creation, recurring schedule generation, and billing summary formatting all support 'quarterly' using the same label convention as monthly and annual ('Quarterly (3 mo, 8% off)'). Keep all existing tests passing.",
    targetFiles: [
      "src/billing/tax-rules.ts",
      "src/billing/invoice-engine.ts",
      "src/billing/summary-format.ts",
    ],
    targetSymbols: [
      "CADENCE_RULES",
      "DEFAULT_TERMS_DAYS_BY_CADENCE",
      "CADENCE_LABELS",
      "formatCadenceLabel",
      "calculateSubscriptionTotal",
      "createInvoice",
    ],
    targetLocations: [
      locateSymbol("src/billing/tax-rules.ts", "CADENCE_RULES", /^export const CADENCE_RULES/),
      locateSymbol(
        "src/billing/invoice-engine.ts",
        "DEFAULT_TERMS_DAYS_BY_CADENCE",
        /^const DEFAULT_TERMS_DAYS_BY_CADENCE/,
      ),
      locateSymbol("src/billing/summary-format.ts", "CADENCE_LABELS", /^const CADENCE_LABELS/),
      locateSymbol(
        "src/billing/summary-format.ts",
        "formatCadenceLabel",
        /^export function formatCadenceLabel\(/,
      ),
      locateSymbol(
        "src/billing/invoice-engine.ts",
        "calculateSubscriptionTotal",
        /^export function calculateSubscriptionTotal\(/,
      ),
      locateSymbol(
        "src/billing/invoice-engine.ts",
        "createInvoice",
        /^export function createInvoice\(/,
      ),
    ],
    verify: (repoDir) => runExistingSuiteAndHiddenCheck(repoDir, T2_HIDDEN_SCRIPT),
  },
  {
    id: "T3-cross-module",
    title: "Fix retry backoff jitter overflow, attempt-0 shift, and reset window handling",
    prompt:
      "We have a cross-module retry/backoff bug in the scheduler. First, retry delay calculation shifts attempt 0 to attempt 1 (returning baseDelayMs * multiplier instead of baseDelayMs) and lets jitter push the delay above maxDelayMs (jitterRandom is also not clamped to [0, 1]). Second, when the retry reset window has elapsed, scheduling the next retry fails to reset the attempt counter to 0 before computing exhaustion/delay and returning nextAttempt. Fix both modules so retry delays start cleanly at attempt 0, never exceed maxDelayMs, and properly reset when resetWindowMs has elapsed.",
    targetFiles: ["src/scheduler/backoff.ts", "src/scheduler/cron-planner.ts"],
    targetSymbols: ["computeRetryDelay", "scheduleNextRetry"],
    targetLocations: [
      locateSymbol(
        "src/scheduler/backoff.ts",
        "computeRetryDelay",
        /^export function computeRetryDelay\(/,
      ),
      locateSymbol(
        "src/scheduler/cron-planner.ts",
        "scheduleNextRetry",
        /^export function scheduleNextRetry\(/,
      ),
    ],
    verify: (repoDir) => runExistingSuiteAndHiddenCheck(repoDir, T3_HIDDEN_SCRIPT),
  },
  {
    id: "T4-scoped-subagent",
    title: "Add token-bucket burst support and rate-limit response headers",
    prompt:
      "Upgrade the API rate limiter to use a continuous-refill token bucket honoring optional burstCapacity (effective capacity is Math.max(limit, burstCapacity ?? limit), refilling at limit / windowMs) and export formatRateLimitHeaders(decision) returning X-RateLimit-Limit, X-RateLimit-Remaining (floored >= 0), X-RateLimit-Reset (ceil(resetAtMs / 1000)), plus Retry-After (ceil(retryAfterMs / 1000), min 1) only when !decision.allowed. Wire those headers onto both allowed and 429 rate-limited responses in the API router dispatch path.",
    targetFiles: ["src/api/rate-limiter.ts", "src/api/router.ts"],
    targetSymbols: ["TokenBucketLimiter", "formatRateLimitHeaders", "ApiRouter.dispatch"],
    targetLocations: [
      locateSymbol(
        "src/api/rate-limiter.ts",
        "TokenBucketLimiter",
        /^export class TokenBucketLimiter/,
      ),
      locateSymbol(
        "src/api/router.ts",
        "ApiRouter.dispatch",
        /^\s+dispatch\(req: HttpRequest\): HttpResponse/,
      ),
    ],
    verify: (repoDir) => runExistingSuiteAndHiddenCheck(repoDir, T4_HIDDEN_SCRIPT),
  },
];

export function getNavBenchTask(taskId: NavBenchTaskId): NavBenchTask {
  const found = NAV_BENCH_TASKS.find((task) => task.id === taskId);
  if (!found) {
    throw new Error(`Unknown nav benchmark task: ${taskId}`);
  }
  return found;
}

export function verifyTask(
  repoDir: string,
  taskId: NavBenchTaskId,
): Promise<NavBenchVerifyResult> {
  return getNavBenchTask(taskId).verify(repoDir);
}

// ---------------------------------------------------------------------------
// Reference solutions (used ONLY by tests/nav-bench-fixture.test.ts)
// ---------------------------------------------------------------------------

export function applyReferenceSolution(repoDir: string, taskId: NavBenchTaskId): void {
  if (taskId === "T1-deep-bug") {
    const fixed = BILLING_INVOICE_ENGINE
      .replace(
        `  // BUG: truncates prorated cents with Math.floor instead of Math.round
  const requestedCents = Math.floor(credit.amountCents * ratio);
  // BUG: caps against totalCents instead of remaining balance (totalCents - creditedCents)
  const capCents = invoice.totalCents;`,
        `  const requestedCents = Math.round(credit.amountCents * ratio);
  const capCents = Math.max(0, invoice.totalCents - invoice.creditedCents);`,
      );
    if (fixed === BILLING_INVOICE_ENGINE) throw new Error("T1 patch failed to match");
    writeRepoFile(repoDir, "src/billing/invoice-engine.ts", fixed);
    return;
  }

  if (taskId === "T2-cochange-feature") {
    const fixedTax = BILLING_TAX_RULES_V1
      .replace(
        'export type BillingCadence = "monthly" | "annual";',
        'export type BillingCadence = "monthly" | "quarterly" | "annual";',
      )
      .replace(
        '  annual: { cadence: "annual", months: 12, discountBps: 1500 },',
        '  quarterly: { cadence: "quarterly", months: 3, discountBps: 800 },\n  annual: { cadence: "annual", months: 12, discountBps: 1500 },',
      );
    const fixedEngine = BILLING_INVOICE_ENGINE.replace(
      "  monthly: 30,\n  annual: 60,",
      "  monthly: 30,\n  quarterly: 45,\n  annual: 60,",
    );
    const fixedSummary = BILLING_SUMMARY_FORMAT.replace(
      '  annual: "Annual (12 mo, 15% off)",',
      '  quarterly: "Quarterly (3 mo, 8% off)",\n  annual: "Annual (12 mo, 15% off)",',
    );
    if (
      fixedTax === BILLING_TAX_RULES_V1 ||
      fixedEngine === BILLING_INVOICE_ENGINE ||
      fixedSummary === BILLING_SUMMARY_FORMAT
    ) {
      throw new Error("T2 patch failed to match");
    }
    writeRepoFile(repoDir, "src/billing/tax-rules.ts", fixedTax);
    writeRepoFile(repoDir, "src/billing/invoice-engine.ts", fixedEngine);
    writeRepoFile(repoDir, "src/billing/summary-format.ts", fixedSummary);
    return;
  }

  if (taskId === "T3-cross-module") {
    const fixedBackoff = SCHEDULER_BACKOFF_V1.replace(
      `  // BUG 1: off-by-one shifts attempt === 0 to multiplier^1 instead of multiplier^0
  const effectiveAttempt = attempt <= 0 ? 1 : attempt;
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(policy.multiplier, effectiveAttempt));
  // BUG 2: jitter is not clamped to [0, 1] and final delay is not clamped to maxDelayMs
  const jitter = Math.round(raw * policy.jitterRatio * jitterRandom);
  return raw + jitter;`,
      `  const effectiveAttempt = Math.max(0, attempt);
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(policy.multiplier, effectiveAttempt));
  const safeJitter = clamp(jitterRandom, 0, 1);
  const jitter = Math.round(raw * policy.jitterRatio * safeJitter);
  return Math.min(policy.maxDelayMs, raw + jitter);`,
    );
    const fixedPlanner = SCHEDULER_CRON_PLANNER.replace(
      `  // BUG: ignores resetWindowTriggered and always uses job.attempts instead of resetting to 0
  const attemptUsed = job.attempts;`,
      `  const attemptUsed = resetWindowTriggered ? 0 : job.attempts;`,
    );
    if (fixedBackoff === SCHEDULER_BACKOFF_V1 || fixedPlanner === SCHEDULER_CRON_PLANNER) {
      throw new Error("T3 patch failed to match");
    }
    writeRepoFile(repoDir, "src/scheduler/backoff.ts", fixedBackoff);
    writeRepoFile(repoDir, "src/scheduler/cron-planner.ts", fixedPlanner);
    return;
  }

  if (taskId === "T4-scoped-subagent") {
    const fixedLimiter = `import { ValidationError } from "../utils/errors.ts";

export interface RateLimitPolicy {
  limit: number;
  windowMs: number;
  burstCapacity?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterMs: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export class TokenBucketLimiter {
  private readonly policy: RateLimitPolicy;
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(policy: RateLimitPolicy) {
    if (policy.limit <= 0) throw new ValidationError("Rate limit must be positive");
    if (policy.windowMs <= 0) throw new ValidationError("Rate limit windowMs must be positive");
    this.policy = { ...policy };
    this.capacity = Math.max(policy.limit, policy.burstCapacity ?? policy.limit);
    this.refillRatePerMs = policy.limit / policy.windowMs;
  }

  getPolicy(): RateLimitPolicy {
    return { ...this.policy };
  }

  consume(key: string, nowMs = Date.now(), cost = 1): RateLimitDecision {
    const safeCost = Math.max(1, cost);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else if (nowMs > bucket.lastRefillMs) {
      const refilled = (nowMs - bucket.lastRefillMs) * this.refillRatePerMs;
      bucket.tokens = Math.min(this.capacity, bucket.tokens + refilled);
      bucket.lastRefillMs = nowMs;
    }

    if (bucket.tokens < safeCost) {
      const missing = safeCost - bucket.tokens;
      const retryAfterMs = Math.ceil(missing / this.refillRatePerMs);
      const resetAtMs = nowMs + Math.ceil((this.capacity - bucket.tokens) / this.refillRatePerMs);
      return {
        allowed: false,
        limit: this.policy.limit,
        remaining: Math.max(0, Math.floor(bucket.tokens)),
        resetAtMs,
        retryAfterMs,
      };
    }

    bucket.tokens -= safeCost;
    const resetAtMs = nowMs + Math.ceil((this.capacity - bucket.tokens) / this.refillRatePerMs);
    return {
      allowed: true,
      limit: this.policy.limit,
      remaining: Math.max(0, Math.floor(bucket.tokens)),
      resetAtMs,
      retryAfterMs: 0,
    };
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }
}

export function formatRateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(Math.max(0, Math.floor(decision.remaining))),
    "X-RateLimit-Reset": String(Math.ceil(decision.resetAtMs / 1000)),
  };
  if (!decision.allowed) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
  }
  return headers;
}

export function createRateLimitKey(clientIp: string | undefined, routeKey: string): string {
  return \`\${clientIp ?? "anonymous"}:\${routeKey}\`;
}
`;
    const fixedRouter = API_ROUTER
      .replace(
        `import {
  createRateLimitKey,
  TokenBucketLimiter,
  type RateLimitDecision,
  type RateLimitPolicy,
} from "./rate-limiter.ts";`,
        `import {
  createRateLimitKey,
  formatRateLimitHeaders,
  TokenBucketLimiter,
  type RateLimitDecision,
  type RateLimitPolicy,
} from "./rate-limiter.ts";`,
      )
      .replace(
        `    if (!decision.allowed) {
      this.metrics.rateLimitedCount += 1;
      const limited = buildRateLimitExceededResponse(decision);
      this.recordMetric("rate_limited", limited.status);
      this.logger.warn("Request rate limited", { path: sanitizePathForLog(normalizedPath) });
      return this.finalize(req, limited, startMs);
    }

    const found = findMatchingRoute(req.method, normalizedPath);
    if (!found) {
      const allowed = findAllowedMethods(normalizedPath);
      const res =
        allowed.length > 0
          ? buildMethodNotAllowedResponse(normalizedPath, allowed)
          : buildNotFoundResponse(req);
      this.recordMetric("unmatched", res.status);
      return this.finalize(req, res, startMs);
    }

    const { route, match } = found;
    const res = withErrorBoundary(() => this.invokeRoute(route, match, req, startMs));
    this.recordMetric(route.id, res.status);
    return this.finalize(req, res, startMs);`,
        `    const rateHeaders = formatRateLimitHeaders(decision);
    if (!decision.allowed) {
      this.metrics.rateLimitedCount += 1;
      const limited = mergeResponseHeaders(buildRateLimitExceededResponse(decision), rateHeaders);
      this.recordMetric("rate_limited", limited.status);
      this.logger.warn("Request rate limited", { path: sanitizePathForLog(normalizedPath) });
      return this.finalize(req, limited, startMs);
    }

    const found = findMatchingRoute(req.method, normalizedPath);
    if (!found) {
      const allowed = findAllowedMethods(normalizedPath);
      const res = mergeResponseHeaders(
        allowed.length > 0
          ? buildMethodNotAllowedResponse(normalizedPath, allowed)
          : buildNotFoundResponse(req),
        rateHeaders,
      );
      this.recordMetric("unmatched", res.status);
      return this.finalize(req, res, startMs);
    }

    const { route, match } = found;
    const res = mergeResponseHeaders(
      withErrorBoundary(() => this.invokeRoute(route, match, req, startMs)),
      rateHeaders,
    );
    this.recordMetric(route.id, res.status);
    return this.finalize(req, res, startMs);`,
      );
    if (fixedRouter === API_ROUTER) throw new Error("T4 router patch failed to match");
    writeRepoFile(repoDir, "src/api/rate-limiter.ts", fixedLimiter);
    writeRepoFile(repoDir, "src/api/router.ts", fixedRouter);
    return;
  }

  throw new Error(`Unknown nav benchmark task: ${taskId}`);
}
