import { NextResponse } from 'next/server';
import { authCookie, createSessionToken, credentialsAreValid } from '@/lib/auth';

export async function POST(request: Request) {
  const form = await request.formData();
  const username = String(form.get('username') ?? '');
  const password = String(form.get('password') ?? '');
  if (!credentialsAreValid(username, password)) {
    return NextResponse.json({ error: 'Invalid username or password.' }, { status: 401 });
  }
  const response = NextResponse.json({ ok: true });
  response.cookies.set(authCookie.name, createSessionToken(username), authCookie.options);
  return response;
}
