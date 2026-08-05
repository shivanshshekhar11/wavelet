import { NextResponse } from 'next/server';
import { analyzeCall } from '@/lib/call-analysis';
import { isAuthenticated } from '@/lib/auth';

export const runtime = 'nodejs';

/**
 * Local decoding plus one provider call measured at roughly 20s for a three-minute clip, which
 * exceeds the platform's default 10s function timeout. 60s is the Hobby-tier maximum.
 */
export const maxDuration = 60;

/**
 * Serverless request bodies are capped (4.5MB on Vercel). Rejecting oversized files with a
 * clear per-file message beats surfacing an opaque platform 413 mid-batch.
 */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function isSupportedAudio(file: File): boolean {
  return file.name.toLowerCase().endsWith('.ogg');
}

export async function POST(request: Request) {
  if (!(await isAuthenticated())) return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });

  const form = await request.formData();
  const file = form.get('file');
  const approach = form.get('approach');

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'An audio file is required.' }, { status: 400 });
  }
  if (approach !== 'direct_gemini' && approach !== 'groq_transcript') {
    return NextResponse.json({ error: 'Invalid emotion approach.' }, { status: 400 });
  }
  if (!isSupportedAudio(file)) {
    return NextResponse.json(
      { filename: file.name, error: 'Unsupported file type. This build supports Ogg/Opus clips.' },
      { status: 200 },
    );
  }
  if (file.size === 0) {
    return NextResponse.json({ filename: file.name, error: 'File is empty.' }, { status: 200 });
  }
  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json(
      {
        filename: file.name,
        error: `File is ${(file.size / 1024 / 1024).toFixed(1)}MB, above the ${MAX_FILE_BYTES / 1024 / 1024}MB request limit. Other files in the batch were unaffected.`,
      },
      { status: 200 },
    );
  }

  const analysis = await analyzeCall(file.name, Buffer.from(await file.arrayBuffer()), approach);
  return NextResponse.json(analysis);
}
