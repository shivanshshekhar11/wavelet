/**
 * Bounded inference-configuration experiment for customer emotion classification.
 *
 * Purpose: the earlier provider screen rejected swapping model *vendors*. It never tested
 * inference configuration on the already-approved providers. Every prior benchmark used
 * no reasoning budget, a label-first response schema, and a single input modality.
 * This script varies only those controls.
 *
 * Discipline notes:
 * - Configurations are chosen from a-priori reasoning, not by hill-climbing on three labels.
 *   Any accuracy change measured here is weak evidence, not hidden-set validation.
 * - Production source code is intentionally left unchanged. This is a measurement runner.
 * - Audio goes only to the already-approved Gemini and Groq processors. Transcripts and PCM
 *   stay in memory and are never written to disk or logged.
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { analyzeOggOpus, type DspAnalysis } from '../src/lib/audio-dsp.js';
import { transcribeAudioWithGroq } from '../src/lib/groq-transcription.js';
import {
  AUDIO_EVIDENCE_INSTRUCTIONS,
  EMOTIONAL_INTENSITIES,
  EMOTIONAL_TONES,
  EMOTION_CLASSIFIER_PROMPT,
} from '../src/lib/gemini-emotion.js';

const LITE_MODEL = 'gemini-3.5-flash-lite';
const FLASH_MODEL = 'gemini-3.5-flash';

interface ExpectedEmotion {
  emotional_tone: string;
  emotional_intensity: string;
}

interface Label {
  name: string;
  expected: ExpectedEmotion;
}

interface ExperimentConfig {
  id: string;
  rationale: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  evidenceFirst: boolean;
  includeTranscript: boolean;
  includeDspContext: boolean;
}

interface Prediction {
  emotional_tone: string;
  emotional_intensity: string;
  confidence: number;
  customer_identification?: string;
  evidence?: string;
}

interface RunOutcome {
  config: string;
  file: string;
  expected: ExpectedEmotion;
  prediction?: Prediction;
  toneMatch: boolean;
  intensityMatch: boolean;
  latencyMs: number;
  promptTokens: number;
  thoughtTokens: number;
  outputTokens: number;
  error?: string;
}

/** Same manifest contract as the other harnesses: name,result_json with quoted JSON. */
function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.trim().split(/\r?\n/);
  if (rows.shift() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }

  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) throw new Error(`Malformed labels.csv row ${index + 2}.`);
    const name = row.slice(0, separator);
    const csvJson = row.slice(separator + 1).trim();
    if (!csvJson.startsWith('"') || !csvJson.endsWith('"')) {
      throw new Error(`Expected a quoted result_json in row ${index + 2}.`);
    }
    const parsed = JSON.parse(csvJson.slice(1, -1).replaceAll('""', '"')) as Record<string, unknown>;
    if (
      typeof parsed.emotional_tone !== 'string' ||
      typeof parsed.emotional_intensity !== 'string'
    ) {
      throw new Error(`result_json in row ${index + 2} lacks emotion labels.`);
    }
    return {
      name,
      expected: {
        emotional_tone: parsed.emotional_tone,
        emotional_intensity: parsed.emotional_intensity,
      },
    };
  });
}

const LABEL_FIRST_SCHEMA = {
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
 * Forces the model to commit to who the customer is and what their delivery sounds like
 * *before* emitting a label. Decoding is sequential, so ordering is a real constraint.
 */
const EVIDENCE_FIRST_SCHEMA = {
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

/** Reuses the production instructions so the experiment reflects shipped behavior. */
const EVIDENCE_FIRST_INSTRUCTIONS = AUDIO_EVIDENCE_INSTRUCTIONS;

/** Factual measurements only. The model must not label emotion from noise. */
function describeDsp(dsp: DspAnalysis): string {
  const d = dsp.diagnostics;
  return `
LOCAL ACOUSTIC MEASUREMENTS (deterministic DSP, for audibility context only — do not infer emotion from these):
duration_seconds: ${d.durationSeconds.toFixed(1)}
speech_rms: ${d.speechRms.toFixed(4)}
noise_floor_rms: ${d.noiseFloorRms.toFixed(4)}
noise_to_speech_ratio: ${d.noiseToSpeechRatio.toFixed(3)}
clipping_fraction: ${d.clippingFraction.toFixed(5)}
longest_silence_seconds: ${d.longestSilenceSeconds.toFixed(1)}
channel_correlation: ${d.stereoCorrelation === null ? 'mono' : d.stereoCorrelation.toFixed(3)}
Use this only to calibrate how confidently the customer's voice can be judged.`;
}

const PERCEPTION_PROBE_PROMPT = `Describe what you actually hear in this call recording. Do not classify it and do not return JSON.

Report in plain prose:
1. How many distinct speakers you hear, and which one is the customer.
2. The customer's vocal delivery: pitch, pace, volume, steadiness, strain, sighs, warmth or flatness, and how it changes across the call.
3. Whether the customer's voice sounds emotionally escalated, mildly annoyed, calm, or pleased — and the specific acoustic cue that tells you so.
4. State plainly whether you are judging from vocal sound or mainly from the words, and say so honestly if you cannot hear prosody reliably.`;

interface UsageMetadataLike {
  promptTokenCount?: number;
  thoughtsTokenCount?: number;
  candidatesTokenCount?: number;
}

function extractUsage(usage: UsageMetadataLike | undefined) {
  return {
    promptTokens: usage?.promptTokenCount ?? 0,
    thoughtTokens: usage?.thoughtsTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
  };
}

interface ClipContext {
  bytes: Buffer;
  dsp: DspAnalysis;
  transcript?: string;
}

async function runConfig(
  client: GoogleGenAI,
  config: ExperimentConfig,
  label: Label,
  clip: ClipContext,
): Promise<RunOutcome> {
  const base: RunOutcome = {
    config: config.id,
    file: label.name,
    expected: label.expected,
    toneMatch: false,
    intensityMatch: false,
    latencyMs: 0,
    promptTokens: 0,
    thoughtTokens: 0,
    outputTokens: 0,
  };

  let prompt = EMOTION_CLASSIFIER_PROMPT;
  if (config.evidenceFirst) prompt += `\n${EVIDENCE_FIRST_INSTRUCTIONS}`;
  if (config.includeDspContext) prompt += `\n${describeDsp(clip.dsp)}`;
  if (config.includeTranscript && clip.transcript) {
    prompt += `\n\nVERBATIM TRANSCRIPT OF THE SAME CALL (aligns with the audio; the audio remains authoritative for vocal affect):\n${clip.transcript}`;
  }

  const startedAt = performance.now();
  try {
    const response = await client.models.generateContent({
      model: config.model,
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: 'audio/ogg',
                data: clip.bytes.toString('base64'),
              },
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: config.evidenceFirst ? EVIDENCE_FIRST_SCHEMA : LABEL_FIRST_SCHEMA,
        temperature: 0,
        ...(config.thinkingLevel ? { thinkingConfig: { thinkingLevel: config.thinkingLevel } } : {}),
      },
    });

    const usage = extractUsage(response.usageMetadata);
    const prediction = JSON.parse(response.text ?? '') as Prediction;
    return {
      ...base,
      ...usage,
      prediction,
      toneMatch: prediction.emotional_tone === label.expected.emotional_tone,
      intensityMatch: prediction.emotional_intensity === label.expected.emotional_intensity,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      ...base,
      latencyMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message.slice(0, 220) : 'Unknown error.',
    };
  }
}

const CONFIGS: ExperimentConfig[] = [
  {
    id: 'A_baseline',
    rationale: 'Reproduce the known baseline: no reasoning, label-first, audio only.',
    model: LITE_MODEL,
    evidenceFirst: false,
    includeTranscript: false,
    includeDspContext: false,
  },
  {
    id: 'B_thinking',
    rationale: 'Isolate reasoning budget as the single changed variable.',
    model: LITE_MODEL,
    thinkingLevel: ThinkingLevel.HIGH,
    evidenceFirst: false,
    includeTranscript: false,
    includeDspContext: false,
  },
  {
    id: 'C_evidence',
    rationale: 'Force customer identification and vocal evidence before the label.',
    model: LITE_MODEL,
    thinkingLevel: ThinkingLevel.HIGH,
    evidenceFirst: true,
    includeTranscript: false,
    includeDspContext: false,
  },
  {
    id: 'D_fusion',
    rationale: 'Fuse audio, verbatim transcript, and local DSP measurements in one call.',
    model: LITE_MODEL,
    thinkingLevel: ThinkingLevel.HIGH,
    evidenceFirst: true,
    includeTranscript: true,
    includeDspContext: true,
  },
  {
    id: 'E_fusion_flash',
    rationale: 'Best configuration on a higher-capacity model to separate capacity from method.',
    model: FLASH_MODEL,
    thinkingLevel: ThinkingLevel.HIGH,
    evidenceFirst: true,
    includeTranscript: true,
    includeDspContext: true,
  },
];

async function main(): Promise<void> {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is required.');
  const samplesDirectory = path.resolve('Samples');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));
  const available = new Set(await readdir(samplesDirectory));
  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const needsTranscript = CONFIGS.some((config) => config.includeTranscript);

  const clips = new Map<string, ClipContext>();
  for (const label of labels) {
    if (!available.has(label.name)) continue;
    const bytes = await readFile(path.join(samplesDirectory, label.name));
    const dsp = await analyzeOggOpus(bytes);
    let transcript: string | undefined;
    if (needsTranscript && process.env.GROQ_API_KEY) {
      try {
        transcript = (
          await transcribeAudioWithGroq({ filename: label.name, bytes, mimeType: 'audio/ogg' })
        ).text;
      } catch (error) {
        console.log(
          `Transcription unavailable for ${label.name}: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    clips.set(label.name, { bytes, dsp, transcript });
  }

  console.log('=== Perception probe: does the model actually hear prosody? ===\n');
  for (const [name, clip] of clips) {
    try {
      const probe = await client.models.generateContent({
        model: LITE_MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              { text: PERCEPTION_PROBE_PROMPT },
              { inlineData: { mimeType: 'audio/ogg', data: clip.bytes.toString('base64') } },
            ],
          },
        ],
        config: { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } },
      });
      const expected = labels.find((label) => label.name === name)?.expected;
      console.log(`--- ${name} (label: ${expected?.emotional_tone}/${expected?.emotional_intensity}) ---`);
      console.log(`${(probe.text ?? '').trim()}\n`);
    } catch (error) {
      console.log(`--- ${name}: probe failed: ${error instanceof Error ? error.message : 'error'}\n`);
    }
  }

  const outcomes: RunOutcome[] = [];
  for (const config of CONFIGS) {
    console.log(`\n=== ${config.id} (${config.model}) — ${config.rationale} ===`);
    for (const label of labels) {
      const clip = clips.get(label.name);
      if (!clip) continue;
      const outcome = await runConfig(client, config, label, clip);
      outcomes.push(outcome);
      console.log(
        `${label.name}: expected ${label.expected.emotional_tone}/${label.expected.emotional_intensity} | got ${outcome.prediction?.emotional_tone ?? 'ERROR'}/${outcome.prediction?.emotional_intensity ?? '-'} | tone ${outcome.toneMatch ? 'HIT' : 'miss'} intensity ${outcome.intensityMatch ? 'HIT' : 'miss'} | ${outcome.latencyMs}ms | thoughts ${outcome.thoughtTokens}${outcome.error ? ` | ${outcome.error}` : ''}`,
      );
      if (outcome.prediction?.evidence) {
        console.log(`   customer: ${outcome.prediction.customer_identification}`);
        console.log(`   evidence: ${outcome.prediction.evidence}`);
      }
    }
  }

  console.log('\n=== Summary (3 labeled calls only — weak evidence by construction) ===');
  console.table(
    CONFIGS.map((config) => {
      const rows = outcomes.filter((outcome) => outcome.config === config.id);
      const completed = rows.filter((outcome) => !outcome.error);
      return {
        config: config.id,
        model: config.model,
        thinking: config.thinkingLevel ?? 'default',
        evidence_first: config.evidenceFirst,
        transcript: config.includeTranscript,
        tone: `${completed.filter((outcome) => outcome.toneMatch).length}/${completed.length}`,
        intensity: `${completed.filter((outcome) => outcome.intensityMatch).length}/${completed.length}`,
        avg_ms: completed.length
          ? Math.round(completed.reduce((sum, outcome) => sum + outcome.latencyMs, 0) / completed.length)
          : 0,
        prompt_tokens: completed.reduce((sum, outcome) => sum + outcome.promptTokens, 0),
        thought_tokens: completed.reduce((sum, outcome) => sum + outcome.thoughtTokens, 0),
        output_tokens: completed.reduce((sum, outcome) => sum + outcome.outputTokens, 0),
        errors: rows.length - completed.length,
      };
    }),
  );
}

void main();
