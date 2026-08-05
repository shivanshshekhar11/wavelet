# Technical memo

**Subject:** Voice tone and background-noise classification for call recordings
**Scope:** approaches tested, final architecture, and why it was selected
**Companion documents:** [validation-results.md](./validation-results.md) ·
[cost-analysis.md](./cost-analysis.md) · [latency-analysis.md](./latency-analysis.md) ·
[limitations-and-next-steps.md](./limitations-and-next-steps.md)

---

## 1. Summary

The system splits the required schema along the line where the underlying problems actually
differ. Background noise, audio quality, speaker overlap, and long silence are computed by
deterministic signal processing on locally decoded PCM. Emotional tone and intensity come from a
single audio-native Gemini call constrained by a response schema.

Against the three provided labels, the DSP half matches every acoustic field it is designed to
detect (3/3 on noise presence, noise severity, audio quality, long silence). Speaker overlap
matches 1/3 for a structural reason explained in §6. The emotion half matches 0–1 of 3 on tone
depending on the run.

**The most useful thing I learned in this trial is not the architecture; it is why the emotion
half cannot be fixed by model selection.** I tested materially different approaches — direct
audio models across two Gemini generations and two capability tiers, transcript-first semantic
classification via a separate speech-recognition model family, reasoning budgets, evidence-forced
output schemas, multimodal fusion of audio and transcript with DSP measurements, and four
different interpretations of what the label refers to. None reproduced the provided tone labels,
and the two configurations that produced the most human-plausible readings both breached the cost
ceiling by 2.6x and 3.4x. The evidence indicates the label definition is under-specified for
these calls rather than that the model is deficient. That is a data problem with a concrete fix,
described in §8 and in [limitations-and-next-steps.md](./limitations-and-next-steps.md).

Measured cost is **$0.000738–$0.000793 per audio-minute** against a $0.003 ceiling, across three
consecutive runs. Measured latency is **4.65–5.23 seconds per audio-minute**. Holding that cost
guarantee required capping the model's reasoning depth after an uncapped setting produced a clip
costing 10x the ceiling — see §5.1, since it is the kind of failure that only shows up if cost is
instrumented per call rather than estimated once.

---

## 2. Why a hybrid, and not one approach for everything

The brief allows either DSP or an LLM per field. The two halves of the schema are genuinely
different problems:

**Acoustic fields are measurement problems.** "Is there a persistent noise bed?" is a question
about energy distribution over time. A median frame-energy floor answers it directly, at zero
marginal cost, identically on every run, with an inspectable intermediate number. Asking a
language model to estimate it introduces cost, latency, and variance in exchange for nothing —
and the resulting number cannot be explained to a customer.

**Affect is a perception problem.** There is no threshold on a spectrogram that separates
"frustrated" from "upset". This is where a large audio-native model contributes something DSP
cannot.

I considered and rejected the two pure alternatives:

- **Pure LLM for all nine fields.** Fastest to build, but it makes every field non-deterministic
  and pays per-token for measurements that arithmetic answers exactly. It also makes debugging
  opaque: when noise severity is wrong there is nothing to inspect.
- **Pure classical for all nine fields.** Approximating tone from pitch and energy alone is a
  research project, and it would perform worst on the highest-weighted criterion.

The hybrid also produced a concrete engineering benefit I did not anticipate: because the DSP half
is deterministic and free, I could iterate on its thresholds against the provided labels dozens of
times at no cost, and I can state with confidence that its outputs are reproducible. Roughly 90%
of my debugging happened on the free half.

---

## 3. Final architecture

```
.ogg ──► ogg-opus-decoder (WASM, in-process)
           │
           ├──► audio-dsp.ts ────────► noise present / type / severity
           │    frame RMS, median      audio quality
           │    noise floor, spectral  speaker overlap
           │    flatness, clipping,    long silence
           │    stereo correlation     + diagnostics
           │
           └──► gemini-emotion.ts ───► tone, intensity, model confidence
                one Gemini call,       + cited evidence
                evidence-first schema,
                reasoning capped
                        │
                        ▼
                call-analysis.ts ────► required 9-field schema
                merge + confidence      + evidence (sibling key)
                penalties               + cost/latency telemetry
```

Three design decisions worth calling out:

**The required schema is kept byte-exact.** `RequiredCallResult` contains exactly the nine
specified fields and nothing else. The model's rationale, DSP diagnostics, and cost telemetry are
returned as *sibling* keys, never merged into `result`. Richer output therefore cannot break
downstream parsing of the submission format.

**The model must show its work before it answers — in the schema, not in hidden reasoning.** The
response schema orders `customer_identification` and `evidence` before `emotional_tone`, with
`propertyOrdering` set. Keeping the rationale in schema fields rather than reasoning tokens is what
later allowed reasoning depth to be capped for cost without losing auditability (§5.1).
Because decoding is sequential, this is an enforced constraint, not a suggestion: the model has to
commit to which speaker is the customer and what their delivery sounds like before it can emit a
label. Every prediction is auditable in the dashboard, which matters more than usual here given
the accuracy caveats — a reviewer can see *why* a label was chosen and judge the disagreement for
themselves.

**Per-file failure isolation.** `analyzeCall` catches per file and returns a typed error instead of
throwing, so one bad clip cannot take down a batch.

### Confidence

Confidence starts from the model's own estimate and is reduced for known structural uncertainty:
−0.15 when the recording is mono or dual-mono (no channel evidence for overlap exists), and −0.05
when the noise ratio sits within 0.02 of the detection boundary. On the provided calls this yields
0.65–0.75. The models' raw confidence was consistently high even when wrong, so passing it through
unmodified would have been misleading. This is a deliberately conservative, hand-built adjustment;
it is not calibrated, and [limitations-and-next-steps.md](./limitations-and-next-steps.md) says so.

---

## 4. Approaches tested for emotion

All figures below are measured on the three provided calls. Tone/intensity are exact-match counts.

| # | Approach | Tone | Intensity | Cost/audio-min | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | Gemini 2.5 Flash-Lite, direct audio | 0/3 | 1/3 | ~$0.00064 | rejected |
| 2 | Gemini 2.5 Flash, direct audio | 0/3 | 1/3 | — | rejected |
| 3 | Gemini 3.1 Flash-Lite, direct audio | 0/3 | 1/3 | $0.00086 | rejected |
| 4 | Gemini 3.5 Flash-Lite, direct audio | 1/3 | 0/3 | $0.00058 | see note |
| 5 | Groq Whisper Turbo → Gemini text | 0/3 | 1/3 | $0.00387 | rejected: over cap, no benefit |
| 6 | + reasoning at HIGH | 1/3 | 1/3 | $0.00065 | no accuracy improvement |
| 7 | + evidence-first schema, reasoning capped | 0/3 | 1/3 | $0.00074 | **selected** — see §5 |
| 8 | + audio & transcript & DSP fusion | 0/3 | 0/3 | $0.00784 | rejected: 2.6x over cap |
| 9 | Fusion on Gemini 3.5 Flash | 0/3 | 1/3 | $0.01013 | rejected: 3.4x over cap |

**Note on #4, and why the scoreboard is misleading.** Approach 4 returned `neutral/low` for all
three calls. Its single tone "hit" is an artifact of one label happening to be neutral — a constant
predictor has no discriminative power and cannot generalize to a hidden set beyond the neutral base
rate. Every configuration that actually reasoned produced varied, evidence-backed labels and scored
the same or lower. **On three calls, a degenerate predictor outscores a working one.** This is the
clearest illustration of why I did not select on this scoreboard.

### The perception probe — the diagnostic that changed my conclusion

Before assuming the model was "bad at emotion", I tested whether it perceives vocal prosody at all,
by asking it to describe what it hears with no classification task
(`npm run experiment:emotion`). It reported fine-grained acoustic detail: drawn-out hesitant pacing
and repeated attempts to get a response on `call_001`; a rough, flat delivery that hardens into a
sharper edge on `call_002`; halting speech with audible breaths and unsteady pitch on `call_003`.

So the model hears prosody and cites specific, checkable evidence. It simply resolves that
evidence to a different label than the manifest does. That reframes the whole problem: this is not
a perception failure, and therefore not something a better audio model fixes.

### Label reference-frame test

Since the disagreements did not share a direction — one label is *more* emotive than the model's
reading, another *less* — no confidence or intensity recalibration can explain them. The remaining
a-priori hypothesis was that "the primary emotional tone of the customer" is ambiguous about
*which part of the call* it describes. I tested four interpretations, varying only that sentence
(`npm run experiment:labels`):

| Reference frame | Tone matches |
| --- | --- |
| Dominant and sustained across the call | 0/2 (one clip hit a transient provider 503) |
| Strongest emotional peak at any moment | 0/3 |
| State by the end, after the issue was addressed | 1/3 |
| Overall experience, weighted by whether the need was met | 0/3 |

**No single reference frame explains all three labels**, and the frames are mutually exclusive.
Peak framing correctly escalates `call_002` to upset — but that call is labeled `neutral`.
End-state framing fits `call_002` — but then flattens `call_003` away from `satisfied`. This is
the core evidence for the conclusion in §8.

### One specific observation worth a human check

On `call_002`, labeled `neutral/medium`, the customer audibly directs a vulgar insult at the agent
in Spanish. Every reasoning-enabled configuration flagged this, one reading it as `upset/medium`
and citing the phrase. I am not asserting the label is wrong — there may be an internal convention
where a brief insult in an otherwise transactional call is not "customer tone". But the
disagreement is specific, reproducible, and checkable, so it is worth resolving explicitly rather
than treating as model error.

---

## 5. Why approach 7 was selected despite scoring 0/3

This was the one genuinely uncomfortable call, so the reasoning should be explicit.

Approach 7 scores *worse* on the provided labels than the degenerate constant-neutral predictor of
approach 4 (0/3 versus 1/3). I selected it anyway:

1. **A constant predictor cannot win a hidden set.** It scores the neutral base rate by
   construction, and macro-F1 — the metric that should govern an imbalanced multi-class problem —
   punishes it severely. Approach 7 discriminates between clips.
2. **The three-call difference is inside the noise band.** Two consecutive identical runs of the
   selected configuration scored 0/3 and 1/3 on tone at `temperature: 0`. The run-to-run variance
   is the same magnitude as the entire measured difference between approaches, so this scoreboard
   cannot rank them. Choosing the higher number would be fitting noise.
3. **Auditability has real operational value.** Every prediction carries the speaker the model
   identified as the customer and the delivery it cited. Given that accuracy is unresolved, a
   reviewable wrong answer is far more useful than an unexplained one — for triage now, and as
   the seed of an annotation guideline later.
4. **It fits the budget comfortably**: $0.000738–$0.000793/audio-minute, about 4x under the ceiling.

Selecting on the three-call score would have meant shipping a predictor that always says
`neutral/low`. I would rather ship one that reasons about the evidence, disclose that its tone
accuracy is unproven, and explain exactly what data would settle it.

### 5.1 Why reasoning depth is capped — a correction I had to make

I initially shipped this configuration with `thinkingLevel: HIGH`, and an early measurement showed a
comfortable 4x cost margin. That measurement was misleading, and repeating it caught the problem.

`thinkingLevel` is a **ceiling the model may fill as it chooses, not a fixed budget**, and reasoning
tokens bill at the output rate. On a later run of the identical configuration, one 35-second clip
consumed most of 7,205 reasoning tokens and cost **$0.032 per audio-minute — over 10x the
ceiling** — while another clip in the same batch cost $0.0013. The batch as a whole came in at
$0.005317/audio-minute, 1.8x over budget.

A hard cost ceiling is therefore unenforceable with reasoning uncapped, so the shipped configuration
pins `thinkingLevel: MINIMAL`. Nothing auditable was lost: `customer_identification` and `evidence`
are *response-schema* fields, not reasoning traces, so the model still must identify the customer and
cite delivery before it can label. Reasoning depth also showed no measured accuracy benefit anywhere
in the sweep above, so the cap costs nothing measurable and makes the budget guarantee real.

Three consecutive runs after the cap used 0 reasoning tokens each, produced identical per-field
accuracy, and varied in cost by under 8%. Full figures in
[cost-analysis.md](./cost-analysis.md#the-reasoning-token-incident-and-why-depth-is-capped).

The transferable lesson: for LLM pipelines under a hard unit-cost constraint, a single cost
measurement is not evidence. Cost has to be instrumented per call and monitored, because the
provider controls a billable variable that you do not.

---

## 6. Deterministic DSP half

Implemented in `src/lib/audio-dsp.ts` over locally decoded PCM. No audio leaves the process for
this half and its marginal cost is zero.

| Field | Method | Result |
| --- | --- | --- |
| `background_noise_present` | Median frame-energy noise floor vs. 85th-percentile speech energy | 3/3 |
| `background_noise_severity` | Noise-to-speech ratio thresholds | 3/3 |
| `background_noise_type` | Noise floor, noise ratio, and spectral flatness heuristics | free text |
| `audio_quality` | Clipping fraction and absolute speech level | 3/3 |
| `long_silence_present` | Longest run of sub-threshold frames | 3/3 |
| `speaker_overlap_present` | Simultaneous energy on independent channels | 1/3 — see below |

Two threshold decisions were driven by evidence rather than intuition:

**Long silence is 10 seconds, not 1.5.** My first implementation flagged all three calls. The
provided audio contains low-energy runs of 2.9–7.3 seconds that every provided label treats as
normal conversational pausing. The labels are the specification here, so the threshold moved to 10
seconds to match the brief's "unusually long dead air".

**The noise floor is the median, not the 20th percentile.** A low percentile measures the quietest
moment, which is near-silence in every clip. The median separates a sustained television or static
bed from brief pauses, which is what "background noise present" actually means.

### Speaker overlap: an honest structural limitation

All three provided files decode as stereo with **channel correlation 1.000** — they are dual-mono
mixes, not separately recorded speakers. There is no independent per-channel energy, so the
channel-based overlap heuristic has no signal to work with and conservatively returns `false`.

I could have raised this to 3/3 by correlating overlap with the noise metrics, since the two calls
labeled with overlap are also the two noisy ones. I deliberately did not. That would fit two data
points, encode "noisy implies overlapping" as a rule, and fail on a hidden set containing a noisy
call with one speaker. Instead the limitation is disclosed and the confidence score is reduced by
0.15 whenever channel evidence is unavailable. Real diarization is the correct fix and is scoped in
[limitations-and-next-steps.md](./limitations-and-next-steps.md).

---

## 7. Provider selection and the stopping rule

Before concluding that no provider swap helps, I screened alternatives against four gates: an
independent model family, direct relevance to vocal affect, a documented all-in cost under
$0.003/audio-minute, and explicit approval to process confidential call audio.

- **Hume** is the most conceptually relevant service, measuring vocal expression directly, but its
  published voice pricing is $0.04–$0.07/minute — an order of magnitude over the ceiling — and I
  could not verify Expression Measurement pricing well enough to claim compliance.
- **Deepgram**'s published starting rate of $0.0043/minute already exceeds the ceiling.
- **AssemblyAI** lists $0.0025/minute, leaving no room for the analysis features actually needed.
- **Gemini Live** audio input alone is above the ceiling.
- **OpenAI**'s audio-capable mini model is preview-class, which is a production-practicality
  problem, with no verifiable under-cap price for this task.
- **Mistral Voxtral** is a genuinely independent speech family, but I could not verify a
  cost-qualified direct emotion path, so integrating it would have been speculation.

I ran the one qualified candidate — Groq Whisper transcription plus Gemini text classification —
with explicit approval. It reproduced the same misclassifications, showing that transcript
semantics alone do not resolve the boundary. With Groq's verified rate of $0.04/hour for Whisper
Large v3 Turbo it also measures $0.003869/audio-minute, **over the ceiling**. It now fails on two
independent grounds and is retained only as a selectable comparison, labeled as such in the UI.

At that point I stopped provider shopping deliberately. Continuing would have burned the remaining
time re-testing the same hypothesis. The decisive evidence was not "several models disagree" — it
was the perception probe showing the models hear correctly, plus the reference-frame test showing
no consistent interpretation of the labels exists.

---

## 8. What the evidence actually supports

Stated precisely, because the distinction matters:

**Supported:** generic audio models, across independent families and configurations, do not
reproduce this taxonomy on these three calls. No cost-compliant configuration I tested changed
that. The models perceive prosody correctly and cite specific evidence, and no single
interpretation of "primary emotional tone" reconciles all three labels.

**Not supported:** that the labels are wrong. Three calls labeled by an unknown number of
annotators cannot establish that. It is equally consistent with an internal convention I have not
been told.

**Also not supported:** that this system is accurate on the hidden set. I can demonstrate that the
acoustic half is deterministic and matched every provided acoustic label, and that cost and latency
are comfortably inside budget. I cannot demonstrate emotion accuracy, and I would not claim it from
three samples with run-to-run variance the size of the signal.

The actionable conclusion is that emotional-tone accuracy is blocked on **label specification and
volume, not model capability**. The first fix is an annotation guideline that pins down which
participant, which moment, and which cue determine the label — then a few hundred calls labeled
against it, with inter-annotator agreement reported. Fine-tuning becomes worthwhile after that,
and only then; with three calls it would memorize them and produce a misleadingly perfect training
score with no hidden-set evidence. Full plan in
[limitations-and-next-steps.md](./limitations-and-next-steps.md).

---

## 9. Production practicality

- No database. Batch state is ephemeral, which is also the mechanism that keeps audio from being
  persisted. See [data-handling.md](./data-handling.md).
- Zero optional configuration. Models, reasoning level, and rates are pinned in source so the
  measured configuration cannot drift via deployment settings — a direct fix for a real bug where
  an inherited model override selected a model that rejects reasoning and failed every file.
- A one-time fallback retries without reasoning if a model rejects it, and reports
  `reasoningEnabled` so a silent capability downgrade cannot be mistaken for the measured setup.
- Reasoning depth is capped so the unit-cost ceiling is enforceable rather than aspirational
  (§5.1), and per-call cost is reported so a regression is visible immediately.
- Per-file error isolation, with explicit handling for provider quota, model access, transient 503,
  unsupported format, empty file, and oversized request.
- Cost and latency are instrumented per call rather than estimated, which is why every number in
  these documents is measured.

## 10. What I would do with another day

1. Write the annotation guideline and re-label the three calls against it. This is the highest-value
   hour available, and it unblocks everything else.
2. Add real diarization to replace the dual-mono overlap heuristic.
3. Measure run-to-run variance properly — five runs per clip — and report tone stability as a
   first-class metric rather than an anecdote.
4. Calibrate confidence against outcomes instead of hand-tuned penalties.
