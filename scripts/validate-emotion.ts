import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  classifyEmotionFromAudio,
  type EmotionEvidence,
  type EmotionPrediction,
  type EmotionUsage,
} from '../src/lib/gemini-emotion.js';
import { geminiCallCostUsd } from '../src/lib/pricing.js';

interface ExpectedEmotion {
  emotional_tone: string;
  emotional_intensity: string;
}

interface Label {
  name: string;
  expected: ExpectedEmotion;
}

interface ValidationResult {
  name: string;
  expected: ExpectedEmotion;
  actual?: EmotionPrediction;
  evidence?: EmotionEvidence;
  usage?: EmotionUsage;
  latencyMs?: number;
  costUsd?: number | null;
  matchesTone: boolean;
  matchesIntensity: boolean;
  error?: string;
}

function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.trim().split(/\r?\n/);
  if (rows.shift() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }

  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) {
      throw new Error(`Malformed labels.csv row ${index + 2}.`);
    }

    const name = row.slice(0, separator);
    const csvJson = row.slice(separator + 1).trim();
    if (!csvJson.startsWith('"') || !csvJson.endsWith('"')) {
      throw new Error(`Expected a quoted result_json in row ${index + 2}.`);
    }

    const parsed = JSON.parse(csvJson.slice(1, -1).replaceAll('""', '"')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`result_json in row ${index + 2} must be an object.`);
    }

    const expected = parsed as Record<string, unknown>;
    if (
      typeof expected.emotional_tone !== 'string' ||
      typeof expected.emotional_intensity !== 'string'
    ) {
      throw new Error(`result_json in row ${index + 2} lacks emotion labels.`);
    }

    return {
      name,
      expected: {
        emotional_tone: expected.emotional_tone,
        emotional_intensity: expected.emotional_intensity,
      },
    };
  });
}

async function main(): Promise<void> {
  const samplesDirectory = path.resolve('Samples');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));
  const availableFiles = new Set(await readdir(samplesDirectory));
  const results: ValidationResult[] = [];

  for (const label of labels) {
    if (!availableFiles.has(label.name)) {
      results.push({
        name: label.name,
        expected: label.expected,
        matchesTone: false,
        matchesIntensity: false,
        error: 'Audio file is missing from Samples.',
      });
      continue;
    }

    try {
      const classified = await classifyEmotionFromAudio({
        filename: label.name,
        bytes: await readFile(path.join(samplesDirectory, label.name)),
        mimeType: 'audio/ogg',
      });
      results.push({
        name: label.name,
        expected: label.expected,
        actual: classified.prediction,
        evidence: classified.evidence,
        usage: classified.usage,
        latencyMs: classified.latencyMs,
        costUsd: geminiCallCostUsd(classified.model, classified.usage),
        matchesTone: classified.prediction.emotional_tone === label.expected.emotional_tone,
        matchesIntensity:
          classified.prediction.emotional_intensity === label.expected.emotional_intensity,
      });
    } catch (error) {
      results.push({
        name: label.name,
        expected: label.expected,
        matchesTone: false,
        matchesIntensity: false,
        error: error instanceof Error ? error.message : 'Unknown processing error.',
      });
    }
  }

  console.table(
    results.map((result) => ({
      file: result.name,
      expected_tone: result.expected.emotional_tone,
      actual_tone: result.actual?.emotional_tone ?? 'ERROR',
      tone_match: result.matchesTone,
      expected_intensity: result.expected.emotional_intensity,
      actual_intensity: result.actual?.emotional_intensity ?? 'ERROR',
      intensity_match: result.matchesIntensity,
      confidence: result.actual?.confidence ?? '—',
      latency_ms: result.latencyMs ?? '—',
      thought_tokens: result.usage?.thoughtTokens ?? '—',
      cost_usd: result.costUsd == null ? 'unknown' : result.costUsd.toFixed(6),
      error: result.error ?? '',
    })),
  );

  for (const result of results) {
    if (!result.evidence) continue;
    console.log(`\n${result.name}`);
    console.log(`  customer: ${result.evidence.customer_identification}`);
    console.log(`  evidence: ${result.evidence.evidence}`);
  }

  const successful = results.filter((result) => !result.error);
  const toneMatches = successful.filter((result) => result.matchesTone).length;
  const intensityMatches = successful.filter((result) => result.matchesIntensity).length;
  console.log(
    `Emotion validation: ${toneMatches}/${successful.length} tone matches; ${intensityMatches}/${successful.length} intensity matches.`,
  );

  if (successful.length !== labels.length || toneMatches !== labels.length || intensityMatches !== labels.length) {
    process.exitCode = 1;
  }
}

void main();
