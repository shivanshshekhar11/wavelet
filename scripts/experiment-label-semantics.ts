/**
 * Label-semantics experiment: which reference frame do AutoAce's labels actually use?
 *
 * Motivation from the configuration experiment: the model demonstrably perceives vocal
 * prosody (see the perception probe) and produces specific, checkable acoustic evidence,
 * yet still disagrees with the manifest. The disagreements do not share a direction, so a
 * confidence or intensity recalibration cannot explain them.
 *
 * The remaining a-priori hypothesis is that "the primary emotional tone of the customer" is
 * under-specified. A human annotator could reasonably label any of:
 *   - the dominant sustained tone across the whole call (our current framing),
 *   - the strongest emotional peak reached at any moment,
 *   - the customer's state by the end of the call, after the issue was handled,
 *   - the customer's overall experience of the interaction, weighted by outcome.
 *
 * This varies ONLY that framing sentence. Everything else — model, reasoning level,
 * evidence-first schema, temperature — is held constant.
 *
 * Honesty constraint: with three labeled calls, picking the highest-scoring framing is
 * fitting three examples. The useful outcome is not a score; it is whether ANY single
 * framing explains all three labels coherently. If none does, that is evidence the labels
 * need an annotation guideline, not a better model.
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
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

interface Framing {
  id: string;
  instruction: string;
}

interface Outcome {
  framing: string;
  model: string;
  file: string;
  expected: ExpectedEmotion;
  tone?: string;
  intensity?: string;
  evidence?: string;
  toneMatch: boolean;
  intensityMatch: boolean;
  error?: string;
}

function parseLabelsCsv(csv: string): Label[] {
  const rows = csv.trim().split(/\r?\n/);
  if (rows.shift() !== 'name,result_json') {
    throw new Error('labels.csv must begin with the name,result_json header.');
  }
  return rows.map((row, index) => {
    const separator = row.indexOf(',');
    if (separator === -1) throw new Error(`Malformed labels.csv row ${index + 2}.`);
    const csvJson = row.slice(separator + 1).trim();
    const parsed = JSON.parse(csvJson.slice(1, -1).replaceAll('""', '"')) as Record<string, unknown>;
    if (
      typeof parsed.emotional_tone !== 'string' ||
      typeof parsed.emotional_intensity !== 'string'
    ) {
      throw new Error(`result_json in row ${index + 2} lacks emotion labels.`);
    }
    return {
      name: row.slice(0, separator),
      expected: {
        emotional_tone: parsed.emotional_tone,
        emotional_intensity: parsed.emotional_intensity,
      },
    };
  });
}

const SCHEMA = {
  type: Type.OBJECT,
  properties: {
    emotional_trajectory: { type: Type.STRING },
    emotional_tone: { type: Type.STRING, enum: EMOTIONAL_TONES },
    emotional_intensity: { type: Type.STRING, enum: EMOTIONAL_INTENSITIES },
    confidence: { type: Type.NUMBER },
  },
  required: ['emotional_trajectory', 'emotional_tone', 'emotional_intensity', 'confidence'],
  propertyOrdering: [
    'emotional_trajectory',
    'emotional_tone',
    'emotional_intensity',
    'confidence',
  ],
} as const;

const TRAJECTORY_INSTRUCTION = `
First fill emotional_trajectory: describe, in order, how the customer's vocal affect changes from the start of the call to the end — where it is calmest, where it is most escalated, and where it settles. Base this on audible delivery, not only on words.`;

const FRAMINGS: Framing[] = [
  {
    id: '1_sustained',
    instruction:
      'Then label the tone that is DOMINANT AND SUSTAINED across the call as a whole. Ignore brief isolated moments.',
  },
  {
    id: '2_peak',
    instruction:
      'Then label the STRONGEST emotional state the customer reaches at ANY point in the call, even if it is brief.',
  },
  {
    id: '3_final_state',
    instruction:
      "Then label the customer's emotional state BY THE END of the call, after their issue has been addressed. Weight the closing portion of the call most heavily.",
  },
  {
    id: '4_experience',
    instruction:
      'Then label how the customer would most likely characterize their OVERALL EXPERIENCE of this interaction, weighting whether their need was ultimately met.',
  },
];

async function classify(
  client: GoogleGenAI,
  model: string,
  framing: Framing,
  label: Label,
  bytes: Buffer,
): Promise<Outcome> {
  const base: Outcome = {
    framing: framing.id,
    model,
    file: label.name,
    expected: label.expected,
    toneMatch: false,
    intensityMatch: false,
  };
  try {
    const response = await client.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `${EMOTION_CLASSIFIER_PROMPT}\n${TRAJECTORY_INSTRUCTION}\n${framing.instruction}`,
            },
            { inlineData: { mimeType: 'audio/ogg', data: bytes.toString('base64') } },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: SCHEMA,
        temperature: 0,
        thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
      },
    });
    const parsed = JSON.parse(response.text ?? '') as {
      emotional_tone: string;
      emotional_intensity: string;
      emotional_trajectory: string;
    };
    return {
      ...base,
      tone: parsed.emotional_tone,
      intensity: parsed.emotional_intensity,
      evidence: parsed.emotional_trajectory,
      toneMatch: parsed.emotional_tone === label.expected.emotional_tone,
      intensityMatch: parsed.emotional_intensity === label.expected.emotional_intensity,
    };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message.slice(0, 200) : 'error' };
  }
}

async function main(): Promise<void> {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is required.');
  const samplesDirectory = path.resolve('Samples');
  const labels = parseLabelsCsv(await readFile(path.join(samplesDirectory, 'labels.csv'), 'utf8'));
  const available = new Set(await readdir(samplesDirectory));
  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  const clips = new Map<string, Buffer>();
  for (const label of labels) {
    if (available.has(label.name)) {
      clips.set(label.name, await readFile(path.join(samplesDirectory, label.name)));
    }
  }

  const outcomes: Outcome[] = [];
  for (const framing of FRAMINGS) {
    console.log(`\n=== ${framing.id} — ${framing.instruction} ===`);
    for (const label of labels) {
      const bytes = clips.get(label.name);
      if (!bytes) continue;
      const outcome = await classify(client, LITE_MODEL, framing, label, bytes);
      outcomes.push(outcome);
      console.log(
        `${label.name}: expected ${label.expected.emotional_tone}/${label.expected.emotional_intensity} | got ${outcome.tone ?? 'ERROR'}/${outcome.intensity ?? '-'} | tone ${outcome.toneMatch ? 'HIT' : 'miss'} intensity ${outcome.intensityMatch ? 'HIT' : 'miss'}${outcome.error ? ` | ${outcome.error}` : ''}`,
      );
      if (outcome.evidence) console.log(`   trajectory: ${outcome.evidence}`);
    }
  }

  // Escalate only a framing that explains at least two of three labels, to separate
  // method from raw model capacity without broad extra spend.
  const promising = FRAMINGS.filter(
    (framing) =>
      outcomes.filter((outcome) => outcome.framing === framing.id && outcome.toneMatch).length >= 2,
  );
  for (const framing of promising) {
    console.log(`\n=== ${framing.id} on ${FLASH_MODEL} (capacity check) ===`);
    for (const label of labels) {
      const bytes = clips.get(label.name);
      if (!bytes) continue;
      const outcome = await classify(client, FLASH_MODEL, framing, label, bytes);
      outcomes.push(outcome);
      console.log(
        `${label.name}: expected ${label.expected.emotional_tone}/${label.expected.emotional_intensity} | got ${outcome.tone ?? 'ERROR'}/${outcome.intensity ?? '-'} | tone ${outcome.toneMatch ? 'HIT' : 'miss'} intensity ${outcome.intensityMatch ? 'HIT' : 'miss'}`,
      );
    }
  }

  console.log('\n=== Framing summary (3 labeled calls — diagnostic, not validation) ===');
  const groups = [...new Set(outcomes.map((outcome) => `${outcome.framing}|${outcome.model}`))];
  console.table(
    groups.map((group) => {
      const rows = outcomes.filter((outcome) => `${outcome.framing}|${outcome.model}` === group);
      const completed = rows.filter((outcome) => !outcome.error);
      return {
        framing: group.split('|')[0],
        model: group.split('|')[1],
        tone: `${completed.filter((outcome) => outcome.toneMatch).length}/${completed.length}`,
        intensity: `${completed.filter((outcome) => outcome.intensityMatch).length}/${completed.length}`,
        predictions: completed.map((outcome) => `${outcome.tone}/${outcome.intensity}`).join(' '),
      };
    }),
  );
}

void main();
