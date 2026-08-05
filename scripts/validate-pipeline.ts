import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  analyzeCall,
  isCallAnalysisSuccess,
  type CallAnalysisTelemetry,
  type EmotionApproach,
  type RequiredCallResult,
} from '../src/lib/call-analysis.js';
import { COST_CEILING_USD_PER_AUDIO_MINUTE } from '../src/lib/pricing.js';

interface Label {
  name: string;
  expected: RequiredCallResult;
}

const RESULT_FIELDS: Array<keyof RequiredCallResult> = [
  'emotional_tone',
  'emotional_intensity',
  'background_noise_present',
  'background_noise_severity',
  'audio_quality',
  'speaker_overlap_present',
  'long_silence_present',
];

function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.trim().split(/\r?\n/);
  if (rows.shift() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }

  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) throw new Error(`Malformed labels.csv row ${index + 2}.`);
    const name = row.slice(0, separator);
    const cell = row.slice(separator + 1).trim();
    const parsed = JSON.parse(cell.slice(1, -1).replaceAll('""', '"')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`result_json in row ${index + 2} must be an object.`);
    }
    const value = parsed as Record<string, unknown>;
    if (
      typeof value.emotional_tone !== 'string' ||
      typeof value.emotional_intensity !== 'string' ||
      typeof value.background_noise_present !== 'boolean' ||
      typeof value.background_noise_type !== 'string' ||
      typeof value.background_noise_severity !== 'string' ||
      typeof value.audio_quality !== 'string' ||
      typeof value.speaker_overlap_present !== 'boolean' ||
      typeof value.long_silence_present !== 'boolean' ||
      typeof value.confidence !== 'number'
    ) {
      throw new Error(`result_json in row ${index + 2} does not satisfy the required schema.`);
    }

    return { name, expected: value as unknown as RequiredCallResult };
  });
}

/** Approach comes from the CLI, not the environment: `npm run validate:pipeline -- groq_transcript`. */
function parseApproachArgument(): EmotionApproach {
  const requested = process.argv[2];
  if (!requested || requested === 'direct_gemini') return 'direct_gemini';
  if (requested === 'groq_transcript') return 'groq_transcript';
  throw new Error('Approach argument must be direct_gemini or groq_transcript.');
}

async function main(): Promise<void> {
  const approach = parseApproachArgument();
  const samplesDirectory = path.resolve('Samples');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));
  const summaries: Array<Record<string, string | boolean | number>> = [];
  const fieldMatches = Object.fromEntries(RESULT_FIELDS.map((field) => [field, 0]));
  const telemetry: CallAnalysisTelemetry[] = [];
  const evidence: Array<{ file: string; customer: string; cited: string }> = [];
  let successful = 0;

  for (const label of labels) {
    const analysis = await analyzeCall(
      label.name,
      await readFile(path.join(samplesDirectory, label.name)),
      approach,
    );
    if (!isCallAnalysisSuccess(analysis)) {
      summaries.push({ file: label.name, error: analysis.error });
      continue;
    }

    successful += 1;
    telemetry.push(analysis.telemetry);
    evidence.push({
      file: label.name,
      customer: analysis.evidence.customer_identification,
      cited: analysis.evidence.evidence,
    });
    for (const field of RESULT_FIELDS) {
      if (analysis.result[field] === label.expected[field]) {
        fieldMatches[field] = (fieldMatches[field] ?? 0) + 1;
      }
    }
    summaries.push({
      file: label.name,
      tone: analysis.result.emotional_tone,
      intensity: analysis.result.emotional_intensity,
      noise: analysis.result.background_noise_present,
      noise_severity: analysis.result.background_noise_severity,
      quality: analysis.result.audio_quality,
      overlap: analysis.result.speaker_overlap_present,
      silence: analysis.result.long_silence_present,
      confidence: analysis.result.confidence,
      error: '',
    });
  }

  console.log(`Emotion approach: ${approach}`);
  console.table(summaries);

  for (const item of evidence) {
    console.log(`\n${item.file}`);
    console.log(`  customer: ${item.customer}`);
    console.log(`  evidence: ${item.cited}`);
  }

  if (telemetry.length > 0) {
    const totalSeconds = telemetry.reduce((sum, item) => sum + item.audioDurationSeconds, 0);
    const totalLatencyMs = telemetry.reduce((sum, item) => sum + item.totalLatencyMs, 0);
    const costs = telemetry.map((item) => item.estimatedCostUsd);
    const totalCost = costs.every((cost) => cost !== null)
      ? costs.reduce((sum, cost) => sum + (cost ?? 0), 0)
      : null;
    const audioMinutes = totalSeconds / 60;

    console.log('\nMeasured cost and latency');
    console.log(`  model: ${telemetry[0]?.emotionModel ?? 'unknown'}`);
    console.log(
      `  reasoning requested and accepted: ${telemetry.every((item) => item.reasoningEnabled)}`,
    );
    console.log(`  audio analyzed: ${audioMinutes.toFixed(3)} minutes across ${telemetry.length} files`);
    console.log(
      `  reasoning tokens: ${telemetry.reduce((sum, item) => sum + item.thoughtTokens, 0)} total`,
    );
    console.log(
      `  wall-clock latency: ${(totalLatencyMs / 1000).toFixed(2)}s total, ${(totalLatencyMs / 1000 / audioMinutes).toFixed(2)}s per audio-minute`,
    );
    if (totalCost === null) {
      console.log('  cost: unknown for at least one component (see src/lib/pricing.ts)');
    } else {
      const perMinute = totalCost / audioMinutes;
      console.log(
        `  cost: $${totalCost.toFixed(6)} total, $${perMinute.toFixed(6)} per audio-minute (ceiling $${COST_CEILING_USD_PER_AUDIO_MINUTE}) — ${perMinute <= COST_CEILING_USD_PER_AUDIO_MINUTE ? 'UNDER cap' : 'OVER cap'}`,
      );
    }
  }

  console.log(`\nPipeline field matches: ${JSON.stringify(fieldMatches)} out of ${successful} files.`);
  if (successful !== labels.length || Object.values(fieldMatches).some((count) => count !== labels.length)) {
    process.exitCode = 1;
  }
}

void main();
