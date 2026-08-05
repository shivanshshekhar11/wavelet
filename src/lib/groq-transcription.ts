export interface TranscriptionInput {
  filename: string;
  bytes: Buffer;
  mimeType?: string;
}

export interface TranscriptionResult {
  text: string;
  latencyMs: number;
  model: string;
}

/** Pinned for the same reproducibility reason as the Gemini models. */
export const GROQ_TRANSCRIPTION_MODEL = 'whisper-large-v3-turbo';

function requireGroqApiKey(): string {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GROQ_API_KEY is required. Add the approved key to .env.local; do not commit or share it.',
    );
  }
  return apiKey;
}

function toSafeGroqError(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error('Groq authentication failed. Verify the approved GROQ_API_KEY locally.');
  }
  if (status === 429) {
    return new Error('Groq rate limit or quota was reached. Wait or use a quota-enabled approved key.');
  }
  if (status === 413 || status === 415) {
    return new Error('Groq rejected the audio file size or format. No other files were affected.');
  }
  return new Error(`Groq transcription request failed with HTTP ${status}.`);
}

/**
 * Transcribes an approved clip through Groq. Audio is sent only for inference and is not logged.
 */
export async function transcribeAudioWithGroq(
  audio: TranscriptionInput,
): Promise<TranscriptionResult> {
  if (audio.bytes.length === 0) {
    throw new Error(`${audio.filename} is empty.`);
  }

  const body = new FormData();
  body.set(
    'file',
    new Blob([new Uint8Array(audio.bytes)], { type: audio.mimeType ?? 'audio/ogg' }),
    audio.filename,
  );
  body.set('model', GROQ_TRANSCRIPTION_MODEL);
  body.set('response_format', 'json');

  const startedAt = performance.now();
  const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${requireGroqApiKey()}` },
    body,
  });

  if (!response.ok) {
    throw toSafeGroqError(response.status);
  }

  const payload: unknown = await response.json();
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Groq returned an invalid transcription response.');
  }

  const text = (payload as Record<string, unknown>).text;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Groq returned an empty transcript.');
  }

  return {
    text,
    latencyMs: Math.round(performance.now() - startedAt),
    model: GROQ_TRANSCRIPTION_MODEL,
  };
}
