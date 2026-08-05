import { NextResponse } from 'next/server';
import { authCookie } from '@/lib/auth';

export async function POST() {
  const response = NextResponse.json({ ok: true });
  response.cookies.set(authCookie.name, '', { ...authCookie.options, maxAge: 0 });
  return response;
}
