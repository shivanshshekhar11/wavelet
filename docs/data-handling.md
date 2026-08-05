# Data handling

The brief marks the trial and its audio confidential. This documents exactly what happens to audio
and derived data, and what does not.

---

## What is sent where

### Shipped path — direct Gemini audio (default)

| Step | Location | Data |
| --- | --- | --- |
| Upload | Browser to this app's API | The `.ogg` file, over HTTPS |
| Decode + DSP | In-process, in memory | PCM samples. No network call, no third party. |
| Emotion classification | Google Gemini API | The audio clip, for inference only |
| Response | Back to the browser | Required schema, cited evidence, telemetry |

**One external processor: Google (Gemini).** The acoustic half of the analysis — noise, quality,
overlap, silence — is computed entirely locally and never leaves the process.

### Comparison path — Groq Whisper then Gemini text (opt-in)

Selectable in the dashboard, not the default. Adds **Groq** as a second processor: the audio clip
goes to Groq for transcription, then the resulting transcript text goes to Gemini. The audio itself
is not sent to Gemini on this path.

Both providers were used only with explicit approval for the supplied trial samples.

---

## What is never persisted

The app has **no database and no file storage**, which is a design decision as much as a
simplification — there is no store in which audio could accumulate.

- Uploaded audio is held in memory for the duration of a single request and discarded.
- Decoded PCM is transient, function-scoped, and garbage-collected.
- Transcripts on the comparison path exist only as an in-memory string passed between two calls.
- Predictions are returned to the browser and held in React state. Refreshing the page discards
  them. Exports are user-initiated downloads to the reviewer's own machine.
- No audio, transcript, or prediction is written to disk, logged, or sent to any analytics or
  error-reporting service. There is no third-party telemetry in this app.

## Logging

Provider errors are normalized to short, safe messages before surfacing
(`toSafeGeminiError`, `toSafeGroqError`). Raw provider payloads, audio bytes, and transcripts are
never logged. Error text is truncated to avoid echoing payload fragments.

Validation scripts print predictions and metrics to the console. Two of them can print the model's
cited evidence, which quotes customer speech — that is console output for local development only
and is not written to a file by the scripts themselves.

---

## Repository hygiene

- `Samples/` is **gitignored**. The provided call recordings and `labels.csv` are AutoAce's data and
  are deliberately not committed, even though the validation scripts read them from there.
- `.env` and `.env.local` are gitignored. Only `.env.example` is committed, containing placeholder
  names with no values.
- `tmp-*.txt` and `experiment-*.txt` are gitignored. During development, harness output was
  redirected to such files for inspection; because they can contain transcribed customer speech,
  they were deleted after use and the pattern is ignored to prevent accidental commits.
- [`docs/predictions-provided-calls.json`](./predictions-provided-calls.json) contains the
  nine-field predictions for the provided calls, since that is an explicit deliverable. It contains
  **no** transcript text and no quoted customer speech — the generator excludes the evidence field
  from written artifacts for exactly this reason.
- No API keys or dashboard credentials appear anywhere in the repository or in these documents.

## Credentials

Dashboard credentials are supplied out-of-band, not committed and not written into the README. The
session secret is separate from the password, and session cookies are `httpOnly`, `sameSite: lax`,
and `secure` in production.

---

## For a production deployment

This trial's handling is appropriate for evaluation but would need the following before real
customer audio at scale:

- A written data processing agreement with each provider, and confirmation of whether submitted
  audio may be retained or used for model training. Provider defaults differ and change.
- A documented retention policy, even if the answer stays "retain nothing".
- Region pinning where customer contracts or regulation require data residency.
- Redaction of personally identifiable information from transcripts before any downstream storage —
  service calls routinely contain names, addresses, vehicle identifiers, and payment details.
- Audit logging of who ran analysis over which recordings, which the current no-database design
  intentionally does not provide.
- Customer-facing disclosure that recordings are processed by third-party AI providers.
