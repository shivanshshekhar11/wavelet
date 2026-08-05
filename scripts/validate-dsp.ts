import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeOggOpus, type DspAnalysis } from '../src/lib/audio-dsp.js';

interface ExpectedDsp {
  background_noise_present: boolean;
  background_noise_type: string;
  background_noise_severity: string;
  audio_quality: string;
  speaker_overlap_present: boolean;
  long_silence_present: boolean;
}

interface Label {
  name: string;
  expected: ExpectedDsp;
}

interface ValidationResult {
  name: string;
  expected: ExpectedDsp;
  actual?: DspAnalysis;
  matches: Record<string, boolean>;
  error?: string;
}

const DSP_FIELDS = [
  'background_noise_present',
  'background_noise_severity',
  'audio_quality',
  'speaker_overlap_present',
  'long_silence_present',
] as const;

function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.trim().split(/\r?\n/);
  if (rows.shift() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }

  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) throw new Error(`Malformed labels.csv row ${index + 2}.`);
    const name = row.slice(0, separator);
    const encodedJson = row.slice(separator + 1).trim();
    const parsed = JSON.parse(encodedJson.slice(1, -1).replaceAll('""', '"')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`result_json in row ${index + 2} must be an object.`);
    }
    const value = parsed as Record<string, unknown>;

    if (
      typeof value.background_noise_present !== 'boolean' ||
      typeof value.background_noise_type !== 'string' ||
      typeof value.background_noise_severity !== 'string' ||
      typeof value.audio_quality !== 'string' ||
      typeof value.speaker_overlap_present !== 'boolean' ||
      typeof value.long_silence_present !== 'boolean'
    ) {
      throw new Error(`result_json in row ${index + 2} lacks DSP labels.`);
    }

    return {
      name,
      expected: {
        background_noise_present: value.background_noise_present,
        background_noise_type: value.background_noise_type,
        background_noise_severity: value.background_noise_severity,
        audio_quality: value.audio_quality,
        speaker_overlap_present: value.speaker_overlap_present,
        long_silence_present: value.long_silence_present,
      },
    };
  });
}

async function main(): Promise<void> {
  const samplesDirectory = path.resolve('Samples');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));
  const results: ValidationResult[] = [];

  for (const label of labels) {
    try {
      const actual = await analyzeOggOpus(await readFile(path.join(samplesDirectory, label.name)));
      const matches = Object.fromEntries(
        DSP_FIELDS.map((field) => [field, actual[field] === label.expected[field]]),
      ) as Record<string, boolean>;
      results.push({ name: label.name, expected: label.expected, actual, matches });
    } catch (error) {
      results.push({
        name: label.name,
        expected: label.expected,
        matches: {},
        error: error instanceof Error ? error.message : 'Unknown DSP error.',
      });
    }
  }

  console.table(
    results.map((result) => ({
      file: result.name,
      expected_noise: result.expected.background_noise_present,
      actual_noise: result.actual?.background_noise_present ?? 'ERROR',
      expected_severity: result.expected.background_noise_severity,
      actual_severity: result.actual?.background_noise_severity ?? 'ERROR',
      expected_overlap: result.expected.speaker_overlap_present,
      actual_overlap: result.actual?.speaker_overlap_present ?? 'ERROR',
      expected_silence: result.expected.long_silence_present,
      actual_silence: result.actual?.long_silence_present ?? 'ERROR',
      quality: result.actual?.audio_quality ?? 'ERROR',
      noise_type: result.actual?.background_noise_type ?? '',
      error: result.error ?? '',
    })),
  );

  for (const result of results) {
    if (!result.actual) continue;
    const metrics = result.actual.diagnostics;
    console.log(
      `${result.name}: floor=${metrics.noiseFloorRms.toFixed(4)}, speech=${metrics.speechRms.toFixed(4)}, flatness=${metrics.spectralFlatness.toFixed(3)}, clip=${metrics.clippingFraction.toFixed(5)}, longest-silence=${metrics.longestSilenceSeconds.toFixed(2)}s, stereo-correlation=${metrics.stereoCorrelation?.toFixed(3) ?? 'n/a'}, simultaneous=${metrics.simultaneousSpeechFraction?.toFixed(3) ?? 'n/a'}`,
    );
  }

  const successful = results.filter((result) => !result.error);
  const summary = Object.fromEntries(
    DSP_FIELDS.map((field) => [
      field,
      successful.filter((result) => result.matches[field]).length,
    ]),
  );
  console.log(`DSP field matches: ${JSON.stringify(summary)} out of ${successful.length} files.`);
}

void main();
