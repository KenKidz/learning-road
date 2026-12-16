import crypto from 'node:crypto';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../../shared/types';
import type { AppDb } from '../db/client';
import { userSettings, users } from '../db/schema';
import { env } from '../env';
import { asyncHandler } from '../lib/async-handler';
import { AppError } from '../lib/errors';
import { parseInput } from '../lib/validate';

const COOKIE_NAME = 'lr_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const loginAttempts = new Map<string, { count: number; firstAt: number }>();
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 10;
const SCRYPT_KEYLEN = 64;

function hash(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function scryptAsync(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt);
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, storedHex] = parts;
  if (!salt || !storedHex || storedHex.length !== SCRYPT_KEYLEN * 2) return false;
  const expected = Buffer.from(storedHex, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) return false;
  const derived = await scryptAsync(password, salt);
  return crypto.timingSafeEqual(derived, expected);
}

function sign(payload: string): string {
  return crypto
    .createHmac('sha256', env.sessionSecret)
    .update(`learning-road:${payload}`)
    .digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function createSessionToken(userId = 0): string {
  const payload = `${userId}.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${sign(payload)}`;
}

export function parseSessionToken(
  token: string | undefined,
): { userId: number; expiresAt: number } | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userIdStr, expiresAtStr, signature] = parts;
  if (!userIdStr || !expiresAtStr || !signature) return null;
  if (!/^\d+$/.test(userIdStr) || !/^\d+$/.test(expiresAtStr)) return null;
  const userId = Number(userIdStr);
  const expiresAt = Number(expiresAtStr);
  if (!Number.isSafeInteger(userId) || userId < 0) return null;
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;
  if (!safeEqual(signature, sign(`${userIdStr}.${expiresAtStr}`))) return null;
  return { userId, expiresAt };
}

export function verifySessionToken(token: string | undefined): boolean {
  return parseSessionToken(token) !== null;
}

export function sessionCookieName(): string {
  return COOKIE_NAME;
}

export function resetAuthRateLimitForTests(): void {
  loginAttempts.clear();
}

export async function hasRegisteredUsers(db: AppDb): Promise<boolean> {
  const rows = await db.select({ id: users.id }).from(users).limit(1);
  return rows.length > 0;
}

export async function resolveSession(
  db: AppDb,
  token: string | undefined,
): Promise<{ authenticated: boolean; user: AuthUser | null }> {
  const parsed = parseSessionToken(token);
  if (!parsed) return { authenticated: false, user: null };
  if (parsed.userId === 0) {
    return { authenticated: env.authEnabled, user: null };
  }
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, parsed.userId))
    .limit(1);
  if (!user) return { authenticated: false, user: null };
  return { authenticated: true, user };
}

function setSessionCookie(req: Request, res: Response, userId: number): void {
  res.cookie(COOKIE_NAME, createSessionToken(userId), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clientKey(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function checkRateLimit(req: Request): void {
  const key = clientKey(req);
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.firstAt > WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
  if (entry.count > MAX_ATTEMPTS) {
    throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Quá nhiều lần đăng nhập. Thử lại sau vài phút.');
  }
}

function isUniqueEmailError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const direct = (error as { code?: string }).code;
  const cause = (error as { cause?: { code?: string } }).cause?.code;
  return direct === '23505' || cause === '23505';
}

const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(255));

const registerSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(8).max(500),
    name: z.string().trim().max(100).optional().default(''),
  })
  .strict();

const loginSchema = z
  .object({
    email: emailSchema.optional(),
    password: z.string().min(1).max(500),
  })
  .strict();

export function authRouter(db: AppDb): Router {
  const router = Router();

  router.get(
    '/status',
    asyncHandler(async (req, res) => {
      const [hasUsers, session] = await Promise.all([
        hasRegisteredUsers(db),
        resolveSession(db, req.cookies?.[COOKIE_NAME] as string | undefined),
      ]);
      const required = env.authEnabled || hasUsers;
      const authenticated = required ? session.authenticated : true;
      res.json({
        required,
        authenticated,
        hasUsers,
        passwordAuthEnabled: env.authEnabled,
        user: session.user,
      });
    }),
  );

  router.post(
    '/register',
    // shortcut: open self-registration without email verification or invite gate; add verification/invites before public multi-user hosting
    asyncHandler(async (req, res) => {
      checkRateLimit(req);
      const input = parseInput(registerSchema, req.body);

      const [existing] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, input.email))
        .limit(1);
      if (existing) {
        throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'Email này đã được đăng ký.');
      }

      const passwordHash = await hashPassword(input.password);
      let created: AuthUser | undefined;
      try {
        created = await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(users)
            .values({
              email: input.email,
              name: input.name,
              passwordHash,
            })
            .returning({ id: users.id, email: users.email, name: users.name });
          if (!inserted) throw new Error('Failed to create user');
          await tx.insert(userSettings).values({ userId: inserted.id });
          return inserted;
        });
      } catch (error) {
        if (isUniqueEmailError(error)) {
          throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'Email này đã được đăng ký.');
        }
        throw error;
      }

      loginAttempts.delete(clientKey(req));
      setSessionCookie(req, res, created.id);
      res.status(201).json({
        required: true,
        authenticated: true,
        hasUsers: true,
        passwordAuthEnabled: env.authEnabled,
        user: created,
      });
    }),
  );

  router.post(
    '/login',
    asyncHandler(async (req, res) => {
      checkRateLimit(req);
      const input = parseInput(loginSchema, req.body);

      if (input.email) {
        const [user] = await db
          .select({
            id: users.id,
            email: users.email,
            name: users.name,
            passwordHash: users.passwordHash,
          })
          .from(users)
          .where(eq(users.email, input.email))
          .limit(1);

        if (!user || !(await verifyPassword(input.password, user.passwordHash))) {
          throw new AppError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.');
        }

        loginAttempts.delete(clientKey(req));
        setSessionCookie(req, res, user.id);
        res.json({
          required: true,
          authenticated: true,
          hasUsers: true,
          passwordAuthEnabled: env.authEnabled,
          user: { id: user.id, email: user.email, name: user.name },
        });
        return;
      }

      const hasUsers = await hasRegisteredUsers(db);
      if (!env.authEnabled) {
        if (!hasUsers) {
          res.json({
            required: false,
            authenticated: true,
            hasUsers: false,
            passwordAuthEnabled: false,
            user: null,
          });
          return;
        }
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.');
      }

      const matches = crypto.timingSafeEqual(hash(input.password), hash(env.appPassword));
      if (!matches) {
        throw new AppError(401, 'INVALID_PASSWORD', 'Mật khẩu không đúng.');
      }

      loginAttempts.delete(clientKey(req));
      setSessionCookie(req, res, 0);
      res.json({
        required: true,
        authenticated: true,
        hasUsers,
        passwordAuthEnabled: true,
        user: null,
      });
    }),
  );

  router.post('/logout', (_req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.status(204).end();
  });

  return router;
}
