import { analyzeOggOpus, type DspAnalysis } from './audio-dsp';
import {
  classifyEmotionFromAudio,
  classifyEmotionFromTranscript,
  type EmotionEvidence,
  type EmotionPrediction,
  type EmotionResult,
} from './gemini-emotion';
import { transcribeAudioWithGroq } from './groq-transcription';
import {
  costPerAudioMinute,
  geminiCallCostUsd,
  groqTranscriptionCostUsd,
} from './pricing';

export type EmotionApproach = 'direct_gemini' | 'groq_transcript';

/**
 * The exact submission schema. Nothing else belongs in here — rationale, diagnostics, and
 * telemetry are returned alongside it so the required format stays byte-for-byte correct.
 */
export interface RequiredCallResult {
  emotional_tone: 'neutral' | 'satisfied' | 'frustrated' | 'upset' | 'distressed';
  emotional_intensity: 'low' | 'medium' | 'high';
  background_noise_present: boolean;
  background_noise_type: string;
  background_noise_severity: 'none' | 'low' | 'medium' | 'high';
  audio_quality: 'clear' | 'slightly_impaired' | 'severely_impaired';
  speaker_overlap_present: boolean;
  long_silence_present: boolean;
  confidence: number;
}

export interface CallAnalysisTelemetry {
  emotionModel: string;
  reasoningEnabled: boolean;
  emotionLatencyMs: number;
  transcriptionLatencyMs: number | null;
  totalLatencyMs: number;
  promptTokens: number;
  thoughtTokens: number;
  outputTokens: number;
  /** Null when a component's rate could not be verified; never a guessed number. */
  estimatedCostUsd: number | null;
  estimatedCostUsdPerAudioMinute: number | null;
  audioDurationSeconds: number;
}

export interface CallAnalysisSuccess {
  filename: string;
  result: RequiredCallResult;
  approach: EmotionApproach;
  dsp: DspAnalysis;
  evidence: EmotionEvidence;
  telemetry: CallAnalysisTelemetry;
}

export interface CallAnalysisFailure {
  filename: string;
  approach: EmotionApproach;
  error: string;
}

export type CallAnalysis = CallAnalysisSuccess | CallAnalysisFailure;

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function calculateOverallConfidence(emotion: EmotionPrediction, dsp: DspAnalysis): number {
  let confidence = emotion.confidence;
  // A dual-mono or mono recording has no channel evidence for speaker overlap.
  if (dsp.diagnostics.stereoCorrelation === null || dsp.diagnostics.stereoCorrelation >= 0.92) {
    confidence -= 0.15;
  }
  // Noise near the detection boundary is intrinsically uncertain.
  if (
    dsp.background_noise_present &&
    dsp.diagnostics.noiseToSpeechRatio >= 0.06 &&
    dsp.diagnostics.noiseToSpeechRatio < 0.08
  ) {
    confidence -= 0.05;
  }
  return Number(clamp(confidence).toFixed(2));
}

function mergeResults(emotion: EmotionPrediction, dsp: DspAnalysis): RequiredCallResult {
  return {
    emotional_tone: emotion.emotional_tone,
    emotional_intensity: emotion.emotional_intensity,
    background_noise_present: dsp.background_noise_present,
    background_noise_type: dsp.background_noise_type,
    background_noise_severity: dsp.background_noise_severity,
    audio_quality: dsp.audio_quality,
    speaker_overlap_present: dsp.speaker_overlap_present,
    long_silence_present: dsp.long_silence_present,
    confidence: calculateOverallConfidence(emotion, dsp),
  };
}

interface TranscriptionSummary {
  latencyMs: number;
  model: string;
}

function buildTelemetry(
  emotion: EmotionResult,
  dsp: DspAnalysis,
  transcription: TranscriptionSummary | null,
  totalLatencyMs: number,
): CallAnalysisTelemetry {
  const durationSeconds = dsp.diagnostics.durationSeconds;
  const geminiCost = geminiCallCostUsd(emotion.model, emotion.usage);
  const asrCost =
    transcription === null ? 0 : groqTranscriptionCostUsd(durationSeconds, transcription.model);
  const totalCost = geminiCost === null || asrCost === null ? null : geminiCost + asrCost;

  return {
    emotionModel: emotion.model,
    reasoningEnabled: emotion.reasoningEnabled,
    emotionLatencyMs: emotion.latencyMs,
    transcriptionLatencyMs: transcription?.latencyMs ?? null,
    totalLatencyMs,
    promptTokens: emotion.usage.promptTokens,
    thoughtTokens: emotion.usage.thoughtTokens,
    outputTokens: emotion.usage.outputTokens,
    estimatedCostUsd: totalCost,
    estimatedCostUsdPerAudioMinute:
      totalCost === null ? null : costPerAudioMinute(totalCost, durationSeconds),
    audioDurationSeconds: durationSeconds,
  };
}

/**
 * Runs one selected emotion path and local DSP. Inputs and intermediate transcripts stay
 * in process; callers receive a per-file error instead of a batch-wide exception.
 */
export async function analyzeCall(
  filename: string,
  audio: Buffer,
  approach: EmotionApproach = 'direct_gemini',
): Promise<CallAnalysis> {
  const startedAt = performance.now();
  try {
    let transcription: TranscriptionSummary | null = null;

    const dspPromise = analyzeOggOpus(audio);
    const emotionPromise =
      approach === 'direct_gemini'
        ? classifyEmotionFromAudio({ filename, bytes: audio, mimeType: 'audio/ogg' })
        : transcribeAudioWithGroq({ filename, bytes: audio, mimeType: 'audio/ogg' }).then(
            async (result) => {
              transcription = { latencyMs: result.latencyMs, model: result.model };
              return classifyEmotionFromTranscript(result.text);
            },
          );

    const [dsp, emotion] = await Promise.all([dspPromise, emotionPromise]);
    return {
      filename,
      approach,
      dsp,
      evidence: emotion.evidence,
      result: mergeResults(emotion.prediction, dsp),
      telemetry: buildTelemetry(
        emotion,
        dsp,
        transcription,
        Math.round(performance.now() - startedAt),
      ),
    };
  } catch (error) {
    return {
      filename,
      approach,
      error: error instanceof Error ? error.message : 'Unknown call analysis error.',
    };
  }
}

export function isCallAnalysisSuccess(analysis: CallAnalysis): analysis is CallAnalysisSuccess {
  return 'result' in analysis;
}
