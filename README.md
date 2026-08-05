# AutoAce AI — Voice Tone & Background Noise Analysis

Batch analysis of customer call recordings, producing the required structured schema per clip:
emotional tone and intensity, background noise presence/type/severity, audio quality, speaker
overlap, long silence, and a confidence score.

**Headline result, stated plainly up front:** the deterministic signal-processing half of this
system matches the provided labels on every acoustic field (3/3 on noise presence, noise
severity, audio quality, and long silence). The LLM half does **not** reliably reproduce the
provided emotional-tone labels (0–1 of 3, varying between identical runs), and I could not make
it do so with any model, provider, prompt, or reasoning configuration that fits the cost ceiling.
I treat that as the central finding of this trial rather than something to bury — the evidence
points at an under-specified label definition, not a model-selection problem. The reasoning is in
the [technical memo](./docs/technical-memo.md).

Cost is **$0.000738–$0.000793 per audio-minute** across three measured runs, against the $0.003
ceiling — roughly 4x under, and stable. Getting that stability required capping the model's
reasoning depth; the reason is worth reading in the
[cost analysis](./docs/cost-analysis.md#the-reasoning-token-incident-and-why-depth-is-capped),
because at an uncapped setting a single 35-second clip cost 10x the ceiling.

---

## Hosted dashboard

| | |
| --- | --- |
| URL | `https://wavelet-sigma.vercel.app/login` |
| Username | `autoace` |
| Password | In the message |

Credentials are supplied out-of-band, not committed. See [deployment.md](./docs/deployment.md).

---

## Documentation

| Document | Covers | Deliverable |
| --- | --- | --- |
| [technical-memo.md](./docs/technical-memo.md) | Approaches tested, final architecture, why it was selected | 5 |
| [validation-results.md](./docs/validation-results.md) | Metric, per-field accuracy, per-class performance, confusion matrices | 6 |
| [cost-analysis.md](./docs/cost-analysis.md) | Measured cost per audio-minute and every assumption behind it | 7 |
| [latency-analysis.md](./docs/latency-analysis.md) | Measured processing time per audio-minute and per clip | 8 |
| [limitations-and-next-steps.md](./docs/limitations-and-next-steps.md) | Failure modes, limitations, and how I would actually fix accuracy | 9 |
| [predictions-provided-calls.json](./docs/predictions-provided-calls.json) | Predictions for the three provided calls, required schema | 4 |
| [predictions-provided-calls.csv](./docs/predictions-provided-calls.csv) | Same predictions in `name,result_json` manifest format | 4 |
| [deployment.md](./docs/deployment.md) | Deploy steps, environment variables, post-deploy verification | 2 |
| [data-handling.md](./docs/data-handling.md) | What is sent where, what is never persisted | brief 7 |

The validation results and prediction files are **generated from a real pipeline run** by
`npm run report:validation`, so they cannot drift from measured behavior.

---

## Architecture in one paragraph

Two independent halves, merged into the required schema. Background noise, audio quality,
speaker overlap, and long silence are computed by **deterministic DSP** on locally decoded PCM —
free, fast, reproducible, and explainable. Emotional tone and intensity come from **one
audio-native Gemini call** per clip, constrained by a response schema that forces the model to
identify the customer and cite their vocal delivery before it emits a label. The split is deliberate: acoustic
measurements are a signal-processing problem, and affect is a perception problem. Keeping them in
separate modules (`src/lib/audio-dsp.ts` and `src/lib/gemini-emotion.ts`) means the boundary is
visible in the code, not just claimed in prose.

```
                  ┌─────────────────────────────────────────┐
  .ogg upload ──► │ audio-dsp.ts   (local, $0, in-process)  │──┐
                  │ noise · quality · overlap · silence     │  │
                  └─────────────────────────────────────────┘  │   ┌──────────────────┐
                                                               ├──►│ call-analysis.ts │──► required schema
                  ┌─────────────────────────────────────────┐  │   │ merge + confidence│    + evidence
                  │ gemini-emotion.ts  (one API call)       │──┘   └──────────────────┘    + telemetry
                  │ tone · intensity · cited evidence       │
                  └─────────────────────────────────────────┘
```

Full reasoning, including the two approaches compared and why the alternative was rejected, is in
the [technical memo](./docs/technical-memo.md).

---

## Local setup

Requires **Node.js 24 or newer** (the scripts use the built-in `--env-file` flag).

```bash
npm install
cp .env.example .env.local   # Windows: copy .env.example .env.local
```

Fill in `.env.local`. All five variables are required:

| Variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY` | Gemini API key. Needs access to `gemini-3.5-flash-lite`. |
| `GROQ_API_KEY` | Only used by the optional transcript comparison approach. |
| `DASHBOARD_USERNAME` | Shared dashboard login. |
| `DASHBOARD_PASSWORD` | Shared dashboard login. |
| `DASHBOARD_SESSION_SECRET` | Long random string used to sign the session cookie. |

There are intentionally **no optional configuration variables.** Model names, reasoning level,
and provider rates are pinned in source (`src/lib/gemini-emotion.ts`,
`src/lib/groq-transcription.ts`, `src/lib/pricing.ts`) so the configuration that produced the
measured numbers cannot drift via deployment settings. This is a deliberate fix for a real bug:
an inherited `GEMINI_MODEL` override once selected a model that rejects reasoning, and every file
in the batch failed. That class of failure is now impossible.

Then run it:

```bash
npm run dev     # http://localhost:3000
```

---

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the dashboard locally. |
| `npm run build` | Production build. |
| `npm run check` | TypeScript type check, no emit. |
| `npm run report:validation` | Run the pipeline over `Samples/` and regenerate the validation report and prediction files. |
| `npm run validate:pipeline` | End-to-end run with per-field comparison, cost, and latency. |
| `npm run validate:pipeline -- groq_transcript` | Same, using the transcript comparison approach. |
| `npm run validate:dsp` | DSP fields only. No API calls, no cost. |
| `npm run validate:emotion` | Emotion fields only, via the direct audio path. |
| `npm run validate:groq-text` | Emotion fields only, via Groq transcription then Gemini text. |
| `npm run experiment:emotion` | Reproduce the inference-configuration sweep (reasoning, evidence-first, fusion, model capacity). |
| `npm run experiment:labels` | Reproduce the label reference-frame sweep. |

The two `experiment:*` scripts are the evidence behind the memo's central claim. They are kept in
the repo so the conclusion can be checked rather than taken on trust.

Validation scripts expect the provided `Samples/` folder (`call_001.ogg`, `call_002.ogg`,
`call_003.ogg`, `labels.csv`) in the repo root. That folder is deliberately **not committed** —
it is AutoAce's audio. See [data-handling.md](./docs/data-handling.md).

`npm run validate:pipeline` exits non-zero when any field mismatches a provided label. That is
expected given the documented emotion and overlap limitations; it is a comparison harness, not a
build gate.

---

## Using the dashboard

1. Sign in with the shared credentials.
2. **Upload a batch** — choose a folder, or a ZIP. Either must contain `.ogg` clips and a
   root-level `labels.csv` with a `name,result_json` header.
3. **Select the emotion approach.** Both are selectable in the UI with their measured results
   shown on each card, so no environment change is needed to compare them:
   - *Direct Gemini audio* (default) — ~$0.00077/audio-minute, under the ceiling.
   - *Groq Whisper → Gemini transcript* (comparison) — $0.003869/audio-minute, **over the
     ceiling**, and no accuracy benefit. Kept selectable for transparency, not recommended.
4. **Analyze.** Files are processed one at a time and progress reflects actual completions. One
   bad file produces a per-file error and does not stop the batch.
5. **Review and export.** Each row has a "Why this label" expander showing which speaker the
   model identified as the customer and the vocal delivery it cited. Export as JSON (includes
   evidence and telemetry) or CSV (`name,result_json` format, original filenames preserved).

### Batch validation behavior

- `labels.csv` is required; a missing manifest is reported rather than guessed around.
- Manifest names are cross-checked against uploaded audio, and missing or unmatched files are
  named explicitly.
- Non-`.ogg` files, empty files, and files above 4MB produce per-file errors.
- A UTF-8 BOM in `labels.csv` (what spreadsheet tools add) is handled.

**Format scope:** this build supports Ogg/Opus, the format of the provided evaluation audio. It
decodes in-process via WASM with no FFmpeg system dependency, which keeps deployment simple. Other
formats are rejected with a clear per-file message rather than failing silently. Adding WAV/MP3
would mean bundling a decoder — a known, scoped extension, not a rewrite.

---

## Repository layout

```
src/lib/audio-dsp.ts          deterministic DSP: noise, quality, overlap, silence
src/lib/gemini-emotion.ts     Gemini emotion classification, evidence-first schema
src/lib/groq-transcription.ts Groq Whisper transcription (comparison approach only)
src/lib/call-analysis.ts      merges both halves, confidence, cost/latency telemetry
src/lib/pricing.ts            provider rates and cost-per-audio-minute computation
src/lib/auth.ts               HMAC-signed shared-login session
src/app/                      Next.js dashboard, login, and API routes
scripts/                      validation harnesses, experiments, report generator
docs/                         submission documents
```

## Stack

Next.js 16 with React 19 and TypeScript throughout, `@google/genai` for Gemini,
`ogg-opus-decoder` for local WASM decoding, JSZip for browser-side ZIP extraction. No database:
batch state is ephemeral by design, which is also what keeps audio from being persisted. Auth is a
single shared login, appropriate for a trial and explicitly not a user-account system.
