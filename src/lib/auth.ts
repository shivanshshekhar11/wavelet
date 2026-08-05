import { createHmac, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';

const SESSION_COOKIE = 'autoace_session';
const SESSION_TTL_SECONDS = 60 * 60 * 12;

function requireEnv(name: 'DASHBOARD_USERNAME' | 'DASHBOARD_PASSWORD' | 'DASHBOARD_SESSION_SECRET'): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be configured for dashboard access.`);
  return value;
}

function sign(value: string): string {
  return createHmac('sha256', requireEnv('DASHBOARD_SESSION_SECRET')).update(value).digest('base64url');
}

export function credentialsAreValid(username: string, password: string): boolean {
  const expectedUsername = Buffer.from(requireEnv('DASHBOARD_USERNAME'));
  const expectedPassword = Buffer.from(requireEnv('DASHBOARD_PASSWORD'));
  const suppliedUsername = Buffer.from(username);
  const suppliedPassword = Buffer.from(password);
  return expectedUsername.length === suppliedUsername.length && expectedPassword.length === suppliedPassword.length && timingSafeEqual(expectedUsername, suppliedUsername) && timingSafeEqual(expectedPassword, suppliedPassword);
}

export function createSessionToken(username: string): string {
  const payload = Buffer.from(JSON.stringify({ username, expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifySessionToken(token?: string): boolean {
  if (!token) return false;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return false;
  const expectedSignature = sign(payload);
  if (signature.length !== expectedSignature.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) return false;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { username?: string; expiresAt?: number };
    return value.username === requireEnv('DASHBOARD_USERNAME') && typeof value.expiresAt === 'number' && value.expiresAt > Date.now();
  } catch {
    return false;
  }
}

export async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  return verifySessionToken(cookieStore.get(SESSION_COOKIE)?.value);
}

export const authCookie = {
  name: SESSION_COOKIE,
  options: {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  },
};
