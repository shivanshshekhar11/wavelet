/**
 * Generates the submission's validation artifacts from a real pipeline run, so the numbers in
 * the docs cannot drift from measured reality.
 *
 * Writes:
 *   docs/predictions-provided-calls.json  — required schema per call (deliverable 4)
 *   docs/predictions-provided-calls.csv   — same, in the manifest's name,result_json format
 *   docs/validation-results.md            — metric, per-class table, confusion matrices (deliverable 6)
 *
 * Deliberately excludes the model's evidence text from written artifacts: it quotes customer
 * speech, and the provided audio is AutoAce's confidential data.
 *
 * Usage: npm run report:validation [direct_gemini|groq_transcript]
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  analyzeCall,
  isCallAnalysisSuccess,
  type CallAnalysisTelemetry,
  type EmotionApproach,
  type RequiredCallResult,
} from '../src/lib/call-analysis.js';
import { COST_CEILING_USD_PER_AUDIO_MINUTE } from '../src/lib/pricing.js';
import { EMOTIONAL_INTENSITIES, EMOTIONAL_TONES } from '../src/lib/gemini-emotion.js';

const COMPARED_FIELDS: Array<keyof RequiredCallResult> = [
  'emotional_tone',
  'emotional_intensity',
  'background_noise_present',
  'background_noise_severity',
  'audio_quality',
  'speaker_overlap_present',
  'long_silence_present',
];

interface Label {
  name: string;
  expected: RequiredCallResult;
}

interface Row {
  name: string;
  expected: RequiredCallResult;
  actual: RequiredCallResult;
  telemetry: CallAnalysisTelemetry;
}

function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (rows.shift()?.trim() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }
  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) throw new Error(`Malformed labels.csv row ${index + 2}.`);
    const cell = row.slice(separator + 1).trim();
    const parsed = JSON.parse(cell.slice(1, -1).replaceAll('""', '"')) as RequiredCallResult;
    return { name: row.slice(0, separator).trim(), expected: parsed };
  });
}

function parseApproach(): EmotionApproach {
  const requested = process.argv[2];
  if (!requested || requested === 'direct_gemini') return 'direct_gemini';
  if (requested === 'groq_transcript') return 'groq_transcript';
  throw new Error('Approach must be direct_gemini or groq_transcript.');
}

/** Rows are expected labels, columns are predictions. */
function confusionMatrix(rows: Row[], field: 'emotional_tone' | 'emotional_intensity', classes: readonly string[]): string {
  const header = `| expected \\ predicted | ${classes.join(' | ')} |`;
  const divider = `| --- | ${classes.map(() => '---').join(' | ')} |`;
  const body = classes.map((expectedClass) => {
    const cells = classes.map((predictedClass) => {
      const count = rows.filter(
        (row) => row.expected[field] === expectedClass && row.actual[field] === predictedClass,
      ).length;
      return count === 0 ? '.' : String(count);
    });
    return `| **${expectedClass}** | ${cells.join(' | ')} |`;
  });
  return [header, divider, ...body].join('\n');
}

function perClassTable(rows: Row[], field: 'emotional_tone' | 'emotional_intensity', classes: readonly string[]): string {
  const lines = ['| class | support | predicted | correct | precision | recall | F1 |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const className of classes) {
    const support = rows.filter((row) => row.expected[field] === className).length;
    const predicted = rows.filter((row) => row.actual[field] === className).length;
    const correct = rows.filter(
      (row) => row.expected[field] === className && row.actual[field] === className,
    ).length;
    if (support === 0 && predicted === 0) continue;
    const precision = predicted === 0 ? null : correct / predicted;
    const recall = support === 0 ? null : correct / support;
    const f1 =
      precision === null || recall === null || precision + recall === 0
        ? null
        : (2 * precision * recall) / (precision + recall);
    const format = (value: number | null) => (value === null ? 'n/a' : value.toFixed(2));
    lines.push(
      `| ${className} | ${support} | ${predicted} | ${correct} | ${format(precision)} | ${format(recall)} | ${format(f1)} |`,
    );
  }
  return lines.join('\n');
}

function csvEscape(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function main(): Promise<void> {
  const approach = parseApproach();
  const samplesDirectory = path.resolve('Samples');
  const docsDirectory = path.resolve('docs');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));

  const rows: Row[] = [];
  const failures: Array<{ name: string; error: string }> = [];

  for (const label of labels) {
    const analysis = await analyzeCall(
      label.name,
      await readFile(path.join(samplesDirectory, label.name)),
      approach,
    );
    if (!isCallAnalysisSuccess(analysis)) {
      failures.push({ name: label.name, error: analysis.error });
      continue;
    }
    rows.push({
      name: label.name,
      expected: label.expected,
      actual: analysis.result,
      telemetry: analysis.telemetry,
    });
  }

  if (rows.length === 0) {
    throw new Error(`No file processed successfully: ${failures.map((f) => f.error).join('; ')}`);
  }

  await mkdir(docsDirectory, { recursive: true });

  // Deliverable 4: predictions in the required schema, keyed by original filename.
  const predictions = Object.fromEntries(rows.map((row) => [row.name, row.actual]));
  await writeFile(
    path.join(docsDirectory, 'predictions-provided-calls.json'),
    `${JSON.stringify(predictions, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(docsDirectory, 'predictions-provided-calls.csv'),
    `name,result_json\n${rows
      .map((row) => `${csvEscape(row.name)},${csvEscape(JSON.stringify(row.actual))}`)
      .join('\n')}\n`,
    'utf8',
  );

  const audioMinutes = rows.reduce((sum, row) => sum + row.telemetry.audioDurationSeconds, 0) / 60;
  const totalLatencyMs = rows.reduce((sum, row) => sum + row.telemetry.totalLatencyMs, 0);
  const costs = rows.map((row) => row.telemetry.estimatedCostUsd);
  const totalCost = costs.every((cost) => cost !== null)
    ? costs.reduce((sum, cost) => sum + (cost ?? 0), 0)
    : null;
  const costPerMinute = totalCost === null ? null : totalCost / audioMinutes;

  const fieldAccuracy = COMPARED_FIELDS.map((field) => {
    const correct = rows.filter((row) => row.actual[field] === row.expected[field]).length;
    return { field, correct, total: rows.length };
  });

  const report = `# Validation results

Generated by \`npm run report:validation\` on ${new Date().toISOString()}.
Emotion approach: \`${approach}\`. Model: \`${rows[0]?.telemetry.emotionModel}\`.
Files processed: ${rows.length} of ${labels.length}${failures.length > 0 ? ` (${failures.length} failed)` : ''}.

> **Read the sample-size caveat first.** This is a three-call sanity check, not a validation.
> Every number below is computed over ${rows.length} labeled calls, so a single call moves any
> percentage by ${(100 / rows.length).toFixed(0)} points. Confusion matrices and per-class F1 are
> reported because the brief asks for them, but at this sample size they are illustrative of the
> harness, not evidence of model quality. See "What would make this a real validation" below.

## Metric used

Primary metric is **per-field exact-match accuracy** against the provided \`labels.csv\`, reported
as correct/total per field. For the two enum emotion fields we also report per-class precision,
recall, and F1, and a full confusion matrix.

At production scale the metric that should govern decisions is **macro-averaged F1 per field**,
because the tone classes are expected to be heavily imbalanced (most calls are neutral) and
plain accuracy would reward a constant "neutral" predictor. That failure mode is not theoretical:
an earlier configuration of this system predicted \`neutral/low\` for all three calls and scored
1/3 on tone purely because one label happened to be neutral.

\`background_noise_type\` is excluded from scoring because it is free text, not an enum.

## Per-field accuracy

| field | correct | total | notes |
| --- | --- | --- | --- |
${fieldAccuracy
  .map(({ field, correct, total }) => {
    const notes: Record<string, string> = {
      emotional_tone: 'LLM-derived; see caveats',
      emotional_intensity: 'LLM-derived; see caveats',
      background_noise_present: 'deterministic DSP',
      background_noise_severity: 'deterministic DSP',
      audio_quality: 'deterministic DSP',
      speaker_overlap_present: 'DSP; limited by dual-mono source audio',
      long_silence_present: 'deterministic DSP',
    };
    return `| \`${field}\` | ${correct} | ${total} | ${notes[field] ?? ''} |`;
  })
  .join('\n')}

## Per-call comparison

| file | field | expected | predicted | match |
| --- | --- | --- | --- | --- |
${rows
  .flatMap((row) =>
    COMPARED_FIELDS.map(
      (field) =>
        `| ${row.name} | \`${field}\` | ${String(row.expected[field])} | ${String(row.actual[field])} | ${row.actual[field] === row.expected[field] ? 'yes' : 'no'} |`,
    ),
  )
  .join('\n')}

## Confusion matrix — emotional_tone

${confusionMatrix(rows, 'emotional_tone', EMOTIONAL_TONES)}

### Per-class performance — emotional_tone

${perClassTable(rows, 'emotional_tone', EMOTIONAL_TONES)}

## Confusion matrix — emotional_intensity

${confusionMatrix(rows, 'emotional_intensity', EMOTIONAL_INTENSITIES)}

### Per-class performance — emotional_intensity

${perClassTable(rows, 'emotional_intensity', EMOTIONAL_INTENSITIES)}

## Measured cost and latency for this run

Per clip, from the same run:

| file | audio duration | total latency | latency per audio-minute | cost | cost per audio-minute |
| --- | --- | --- | --- | --- | --- |
${rows
  .map((row) => {
    const t = row.telemetry;
    const minutes = t.audioDurationSeconds / 60;
    return `| ${row.name} | ${t.audioDurationSeconds.toFixed(1)}s | ${(t.totalLatencyMs / 1000).toFixed(2)}s | ${(t.totalLatencyMs / 1000 / minutes).toFixed(2)}s | ${t.estimatedCostUsd === null ? 'unknown' : `$${t.estimatedCostUsd.toFixed(6)}`} | ${t.estimatedCostUsdPerAudioMinute === null ? 'unknown' : `$${t.estimatedCostUsdPerAudioMinute.toFixed(6)}`} |`;
  })
  .join('\n')}

Batch totals:

| measure | value |
| --- | --- |
| audio analyzed | ${audioMinutes.toFixed(3)} minutes across ${rows.length} files |
| reasoning accepted by model | ${rows.every((row) => row.telemetry.reasoningEnabled)} |
| reasoning tokens used | ${rows.reduce((sum, row) => sum + row.telemetry.thoughtTokens, 0)} |
| wall-clock latency | ${(totalLatencyMs / 1000).toFixed(2)}s total, ${(totalLatencyMs / 1000 / audioMinutes).toFixed(2)}s per audio-minute |
| measured cost | ${totalCost === null ? 'unknown for at least one component' : `$${totalCost.toFixed(6)} total, $${costPerMinute?.toFixed(6)} per audio-minute`} |
| cost ceiling | $${COST_CEILING_USD_PER_AUDIO_MINUTE.toFixed(3)} per audio-minute — ${costPerMinute !== null && costPerMinute <= COST_CEILING_USD_PER_AUDIO_MINUTE ? 'under cap' : 'OVER CAP'} |

See [cost-analysis.md](./cost-analysis.md) and [latency-analysis.md](./latency-analysis.md).

## Run-to-run variance

The emotion fields are **not** stable across runs even at \`temperature: 0\`. Two consecutive
identical runs of this pipeline produced tone scores of 0/3 and 1/3. This is expected for a
reasoning-enabled model and is the clearest single reason not to read a three-call score as a
measure of quality: the run-to-run noise is the same size as the entire signal.

The deterministic DSP fields are bit-stable across runs by construction.

## What would make this a real validation

1. **Annotation guideline first.** See [limitations-and-next-steps.md](./limitations-and-next-steps.md);
   the labels do not currently pin down which moment of a call the tone refers to.
2. Several hundred calls, labeled by at least two annotators, with inter-annotator agreement
   (Cohen's kappa) reported. If humans do not agree, no model score is meaningful.
3. Splits held out by **customer and agent**, not by call, to prevent speaker leakage.
4. Stratified k-fold cross-validation, reporting macro-F1 per field with confidence intervals.
5. Confidence calibration measured as expected calibration error, so \`confidence\` becomes
   actionable for routing rather than decorative.
${failures.length > 0 ? `\n## Failures\n\n${failures.map((f) => `- ${f.name}: ${f.error}`).join('\n')}\n` : ''}`;

  await writeFile(path.join(docsDirectory, 'validation-results.md'), report, 'utf8');

  console.log(`Wrote docs/validation-results.md and prediction files for ${approach}.`);
  console.log(
    `Per-field accuracy: ${fieldAccuracy.map(({ field, correct, total }) => `${field} ${correct}/${total}`).join(', ')}`,
  );
  console.log(
    `Cost: ${costPerMinute === null ? 'unknown' : `$${costPerMinute.toFixed(6)}/audio-minute`} | Latency: ${(totalLatencyMs / 1000 / audioMinutes).toFixed(2)}s/audio-minute`,
  );
}

void main();
