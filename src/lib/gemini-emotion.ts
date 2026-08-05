import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

export const EMOTIONAL_TONES = [
  'neutral',
  'satisfied',
  'frustrated',
  'upset',
  'distressed',
] as const;
export const EMOTIONAL_INTENSITIES = ['low', 'medium', 'high'] as const;

type EmotionalTone = (typeof EMOTIONAL_TONES)[number];
type EmotionalIntensity = (typeof EMOTIONAL_INTENSITIES)[number];

export interface EmotionPrediction {
  emotional_tone: EmotionalTone;
  emotional_intensity: EmotionalIntensity;
  confidence: number;
}

/**
 * Auditable rationale the model must commit to before it emits a label. This is deliberately
 * kept out of the required result schema and surfaced alongside it, so a reviewer can check
 * *why* a label was chosen without polluting the submission format.
 */
export interface EmotionEvidence {
  customer_identification: string;
  evidence: string;
}

export interface EmotionUsage {
  promptTokens: number;
  thoughtTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface EmotionResult {
  prediction: EmotionPrediction;
  evidence: EmotionEvidence;
  usage: EmotionUsage;
  latencyMs: number;
  model: string;
  /**
   * False when the configured model rejected reasoning and the request fell back. Surfaced
   * rather than hidden, because the measured accuracy and cost figures assume it is true.
   */
  reasoningEnabled: boolean;
}

export interface AudioInput {
  filename: string;
  bytes: Buffer;
  mimeType?: string;
}

/**
 * Models are pinned in code rather than read from the environment. These exact models produced
 * the cost, latency, and accuracy figures in the technical memo, and an environment override
 * previously selected a model that rejects reasoning outright. Pinning keeps the measured
 * configuration reproducible.
 */
export const AUDIO_MODEL = 'gemini-3.5-flash-lite';
export const TEXT_MODEL = 'gemini-3.5-flash-lite';

export const EMOTION_CLASSIFIER_PROMPT = `You classify only the primary emotional tone expressed by the customer in a production call audio clip. Return one result for the entire clip.

emotional_tone (Enum) Allowed values: neutral | satisfied | frustrated | upset | distressed Definition: The primary emotional tone expressed by the customer. Neutral means no clear positive or negative emotion. Satisfied means pleased, relieved, appreciative, or clearly positive. Frustrated means annoyed, impatient, or dissatisfied without strong anger or distress. Upset means clearly angry, agitated, or strongly dissatisfied. Distressed means highly emotional, overwhelmed, panicked, crying, or otherwise emotionally escalated.

emotional_intensity (Enum) Allowed values: low | medium | high Definition: The strength of the detected emotional tone. Low is subtle or mild. Medium is clear and sustained. High is strong, escalated, or likely to require attention.

Do not infer frustration or distress solely from loudness. Before deciding, silently listen through the complete clip and identify the customer: the person describing or seeking resolution for their own issue. Assess the customer's affect only; ignore the agent's affect, short acknowledgments, and background sounds. Do not choose neutral merely because the customer is calm or polite: select satisfied when relief, appreciation, pleasure, or clearly positive affect is audible. Choose upset when the customer is clearly angry, agitated, or strongly dissatisfied; reserve frustrated for annoyance, impatience, or dissatisfaction that is not strongly escalated. Use vocal expression, wording, and sustained affect, and select the primary customer tone rather than a brief isolated reaction. Confidence is an overall decimal from 0.0 to 1.0: lower it for ambiguous, short, mixed, or hard-to-hear customer speech. Do not assess background noise, audio quality, overlap, or silence; another component handles them.`;

export const AUDIO_EVIDENCE_INSTRUCTIONS = `
Complete these fields in order before labeling:
customer_identification: state which speaker is the customer and the cue that identifies them.
evidence: describe the customer's actual vocal delivery — pitch movement, pace, volume changes, strain, sighs, warmth, or flatness — and quote the words that carry the most affect.
Only then choose emotional_tone and emotional_intensity, and keep them consistent with the evidence you just wrote.`;

export const TRANSCRIPT_EMOTION_CLASSIFIER_PROMPT = `You classify only the primary emotional tone expressed by the customer in a production call transcript. Return one result for the complete call.

emotional_tone (Enum) Allowed values: neutral | satisfied | frustrated | upset | distressed Definition: The primary emotional tone expressed by the customer. Neutral means no clear positive or negative emotion. Satisfied means pleased, relieved, appreciative, or clearly positive. Frustrated means annoyed, impatient, or dissatisfied without strong anger or distress. Upset means clearly angry, agitated, or strongly dissatisfied. Distressed means highly emotional, overwhelmed, panicked, crying, or otherwise emotionally escalated.

emotional_intensity (Enum) Allowed values: low | medium | high Definition: The strength of the detected emotional tone. Low is subtle or mild. Medium is clear and sustained. High is strong, escalated, or likely to require attention.

Identify the customer as the person describing or seeking resolution for their own issue. Assess the customer's language and stated affect only; ignore the agent's affect and short acknowledgments. If the speaker role or tone is ambiguous in the transcript, lower confidence. Do not infer frustration or distress solely from loudness, and do not invent acoustic evidence unavailable in a transcript. Do not assess background noise, audio quality, overlap, or silence; another component handles them.`;

export const TRANSCRIPT_EVIDENCE_INSTRUCTIONS = `
Complete these fields in order before labeling:
customer_identification: state which speaker is the customer and the cue in the transcript that identifies them.
evidence: quote the customer wording that carries the most affect, and state plainly that vocal prosody is unavailable in a transcript.
Only then choose emotional_tone and emotional_intensity, and keep them consistent with the evidence you just wrote.`;

/** Label-first schema. Retained so the experiment runner can reproduce the original baseline. */
export const GEMINI_EMOTION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    emotional_tone: { type: Type.STRING, enum: EMOTIONAL_TONES },
    emotional_intensity: { type: Type.STRING, enum: EMOTIONAL_INTENSITIES },
    confidence: { type: Type.NUMBER },
  },
  required: ['emotional_tone', 'emotional_intensity', 'confidence'],
  propertyOrdering: ['emotional_tone', 'emotional_intensity', 'confidence'],
} as const;

/**
 * Production schema. Decoding is sequential, so ordering the rationale fields first is a real
 * constraint: the model must identify the customer and cite delivery before committing to a label.
 */
export const EVIDENCE_FIRST_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    customer_identification: { type: Type.STRING },
    evidence: { type: Type.STRING },
    emotional_tone: { type: Type.STRING, enum: EMOTIONAL_TONES },
    emotional_intensity: { type: Type.STRING, enum: EMOTIONAL_INTENSITIES },
    confidence: { type: Type.NUMBER },
  },
  required: [
    'customer_identification',
    'evidence',
    'emotional_tone',
    'emotional_intensity',
    'confidence',
  ],
  propertyOrdering: [
    'customer_identification',
    'evidence',
    'emotional_tone',
    'emotional_intensity',
    'confidence',
  ],
} as const;

function isEmotionalTone(value: unknown): value is EmotionalTone {
  return typeof value === 'string' && EMOTIONAL_TONES.includes(value as EmotionalTone);
}

function isEmotionalIntensity(value: unknown): value is EmotionalIntensity {
  return (
    typeof value === 'string' &&
    EMOTIONAL_INTENSITIES.includes(value as EmotionalIntensity)
  );
}

interface ParsedEmotionResponse {
  prediction: EmotionPrediction;
  evidence: EmotionEvidence;
}

function parseEmotionResponse(responseText: string): ParsedEmotionResponse {
  let value: unknown;
  try {
    value = JSON.parse(responseText);
  } catch {
    throw new Error('Gemini returned non-JSON output despite the response schema.');
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Gemini response must be a JSON object.');
  }

  const payload = value as Record<string, unknown>;
  if (
    !isEmotionalTone(payload.emotional_tone) ||
    !isEmotionalIntensity(payload.emotional_intensity) ||
    typeof payload.confidence !== 'number' ||
    !Number.isFinite(payload.confidence) ||
    payload.confidence < 0 ||
    payload.confidence > 1
  ) {
    throw new Error('Gemini response does not satisfy the emotion prediction contract.');
  }

  return {
    prediction: {
      emotional_tone: payload.emotional_tone,
      emotional_intensity: payload.emotional_intensity,
      confidence: payload.confidence,
    },
    evidence: {
      customer_identification:
        typeof payload.customer_identification === 'string' ? payload.customer_identification : '',
      evidence: typeof payload.evidence === 'string' ? payload.evidence : '',
    },
  };
}

function requireGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is required. Copy .env.example to .env.local and set the approved key.',
    );
  }
  return apiKey;
}

function toSafeGeminiError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const normalizedMessage = message.toLowerCase();

  if (
    normalizedMessage.includes('resource_exhausted') ||
    normalizedMessage.includes('quota exceeded')
  ) {
    return new Error(
      'Gemini quota is unavailable for the selected model. Enable billing or use an approved API key from a project with nonzero Gemini API quota, then retry.',
    );
  }

  if (normalizedMessage.includes('not available to new users')) {
    return new Error(
      `The pinned Gemini model (${AUDIO_MODEL}) is unavailable to this API key's project. Use an approved key with access to it.`,
    );
  }

  if (
    normalizedMessage.includes('"code":503') ||
    normalizedMessage.includes('experiencing high demand') ||
    normalizedMessage.includes('status":"unavailable')
  ) {
    return new Error(
      'Gemini is temporarily unavailable due to high demand. Retry the affected file later; it was not processed.',
    );
  }

  return new Error(`Gemini request failed for ${message.slice(0, 500)}`);
}

function isThinkingUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes('thinking level is not supported');
}

/**
 * Reasoning depth is capped at MINIMAL, and this is a cost-correctness decision rather than a
 * quality compromise.
 *
 * `thinkingLevel` is a ceiling the model may fill as it chooses, not a fixed budget, and
 * reasoning tokens bill at the output rate. Measured at HIGH, one 35-second clip consumed most of
 * 7,205 reasoning tokens and cost $0.032 per audio-minute — over 10x the $0.003 ceiling — while a
 * neighbouring clip in the same batch cost $0.0013. That variance makes the hard cost ceiling
 * unenforceable at HIGH.
 *
 * Nothing that makes the output auditable is lost: `customer_identification` and `evidence` are
 * *schema* fields, so the model still has to identify the customer and cite vocal delivery before
 * it can emit a label. Reasoning depth also showed no measured accuracy benefit across the
 * configuration sweep (see docs/technical-memo.md).
 *
 * Falls back once without reasoning if a model rejects the parameter outright (the gemini-2.5
 * family returns HTTP 400), so a model mismatch degrades instead of failing a whole batch. The
 * caller learns which path ran via `reasoningEnabled`.
 */
async function generateWithReasoningFallback(
  client: GoogleGenAI,
  model: string,
  parts: Array<Record<string, unknown>>,
): Promise<{ response: Awaited<ReturnType<GoogleGenAI['models']['generateContent']>>; reasoningEnabled: boolean }> {
  const contents = [{ role: 'user', parts }];
  const baseConfig = {
    responseMimeType: 'application/json',
    responseSchema: EVIDENCE_FIRST_RESPONSE_SCHEMA,
    temperature: 0,
  };

  try {
    return {
      response: await client.models.generateContent({
        model,
        contents,
        config: { ...baseConfig, thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } },
      }),
      reasoningEnabled: true,
    };
  } catch (error) {
    if (!isThinkingUnsupported(error)) throw toSafeGeminiError(error);
    try {
      return {
        response: await client.models.generateContent({ model, contents, config: baseConfig }),
        reasoningEnabled: false,
      };
    } catch (retryError) {
      throw toSafeGeminiError(retryError);
    }
  }
}

interface UsageMetadataLike {
  promptTokenCount?: number;
  thoughtsTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

function extractUsage(usage: UsageMetadataLike | undefined): EmotionUsage {
  return {
    promptTokens: usage?.promptTokenCount ?? 0,
    thoughtTokens: usage?.thoughtsTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
    totalTokens: usage?.totalTokenCount ?? 0,
  };
}

/**
 * Classifies customer emotion from audio with reasoning enabled and rationale emitted before
 * the label. No raw audio is logged or persisted.
 */
export async function classifyEmotionFromAudio(audio: AudioInput): Promise<EmotionResult> {
  if (audio.bytes.length === 0) {
    throw new Error(`${audio.filename} is empty.`);
  }

  const client = new GoogleGenAI({ apiKey: requireGeminiApiKey() });
  const model = AUDIO_MODEL;
  const startedAt = performance.now();
  const { response, reasoningEnabled } = await generateWithReasoningFallback(client, model, [
    { text: `${EMOTION_CLASSIFIER_PROMPT}\n${AUDIO_EVIDENCE_INSTRUCTIONS}` },
    {
      inlineData: {
        mimeType: audio.mimeType ?? 'audio/ogg',
        data: audio.bytes.toString('base64'),
      },
    },
  ]);

  return {
    ...parseEmotionResponse(response.text ?? ''),
    usage: extractUsage(response.usageMetadata),
    latencyMs: Math.round(performance.now() - startedAt),
    model,
    reasoningEnabled,
  };
}

/**
 * Classifies a Groq-produced transcript. The transcript remains in memory and is never logged.
 */
export async function classifyEmotionFromTranscript(transcript: string): Promise<EmotionResult> {
  if (!transcript.trim()) {
    throw new Error('Cannot classify an empty transcript.');
  }

  const client = new GoogleGenAI({ apiKey: requireGeminiApiKey() });
  const model = TEXT_MODEL;
  const startedAt = performance.now();
  const { response, reasoningEnabled } = await generateWithReasoningFallback(client, model, [
    {
      text: `${TRANSCRIPT_EMOTION_CLASSIFIER_PROMPT}\n${TRANSCRIPT_EVIDENCE_INSTRUCTIONS}\n\nTRANSCRIPT:\n${transcript}`,
    },
  ]);

  return {
    ...parseEmotionResponse(response.text ?? ''),
    usage: extractUsage(response.usageMetadata),
    latencyMs: Math.round(performance.now() - startedAt),
    model,
    reasoningEnabled,
  };
}
