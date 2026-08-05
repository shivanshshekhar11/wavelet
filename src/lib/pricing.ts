import type { EmotionUsage } from './gemini-emotion';

/**
 * Cost instrumentation for the trial's $0.003 per-audio-minute ceiling.
 *
 * Rates are USD per 1,000,000 tokens, from current public Gemini API list pricing.
 * Reasoning ("thinking") tokens are billed at the output rate, which is why they are added
 * to output tokens rather than tracked separately for billing.
 *
 * Unknown models deliberately return null instead of a guessed rate: an unverifiable cost
 * claim is worse than an explicit gap.
 */
interface ModelRate {
  inputPerMillion: number;
  outputPerMillion: number;
}

const GEMINI_RATES: Record<string, ModelRate> = {
  'gemini-3.5-flash-lite': { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  'gemini-3.5-flash': { inputPerMillion: 1.5, outputPerMillion: 9.0 },
  'gemini-3.1-flash-lite': { inputPerMillion: 0.25, outputPerMillion: 1.5 },
  'gemini-2.5-flash-lite': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
};

export const COST_CEILING_USD_PER_AUDIO_MINUTE = 0.003;

/** Returns the USD cost of one Gemini call, or null when the model's rate is not known. */
export function geminiCallCostUsd(model: string, usage: EmotionUsage): number | null {
  const rate = GEMINI_RATES[model];
  if (!rate) return null;
  const billedOutputTokens = usage.outputTokens + usage.thoughtTokens;
  return (
    (usage.promptTokens * rate.inputPerMillion) / 1_000_000 +
    (billedOutputTokens * rate.outputPerMillion) / 1_000_000
  );
}

/**
 * Groq speech-to-text rates, in USD per hour of audio transcribed, from the account's published
 * audio model rate card. Billing is per hour of audio rather than per token.
 */
const GROQ_ASR_USD_PER_HOUR: Record<string, number> = {
  'whisper-large-v3-turbo': 0.04,
  'whisper-large-v3': 0.111,
  'distil-whisper': 0.02,
};

/** Returns the ASR cost for a clip, or null when the model's rate is not known. */
export function groqTranscriptionCostUsd(
  durationSeconds: number,
  model: string,
): number | null {
  const perHour = GROQ_ASR_USD_PER_HOUR[model];
  if (perHour === undefined) return null;
  return (durationSeconds / 3600) * perHour;
}

export function costPerAudioMinute(costUsd: number, durationSeconds: number): number | null {
  if (durationSeconds <= 0) return null;
  return costUsd / (durationSeconds / 60);
}
