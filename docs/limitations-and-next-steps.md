# Failure modes, limitations, and next steps

This document is deliberately blunt. Where I cannot demonstrate something, it says so.

---

## 1. The limitations that matter most

### 1.1 Emotional tone accuracy is unproven

The system does not reliably reproduce the provided emotional-tone labels: 0–1 of 3 depending on
the run. I could not fix this with any cost-compliant model, provider, prompt, reasoning setting,
or input modality — see the
[technical memo](./technical-memo.md#4-approaches-tested-for-emotion) for the nine configurations
tested.

What I can state with evidence: the model **perceives** vocal prosody correctly (verified by a
perception probe with no classification task) and cites specific, checkable delivery details. What
I cannot state: that its labels will match AutoAce's on a hidden set.

**Root cause, as far as the evidence supports:** the label definition is under-specified for these
calls, not the model deficient. Four different interpretations of "primary emotional tone" were
tested and none explains all three labels; the interpretations are mutually exclusive. Details in
§4.1.

### 1.2 Emotion output is not stable across runs

At `temperature: 0`, two consecutive identical runs scored tone 0/3 and 1/3. **Run-to-run variance
is the same magnitude as the entire signal being measured.** Two consequences:

- No configuration choice can be justified by a three-call score, including mine.
- Repeated analysis of the same clip may return different tones. For production this argues for
  caching results per clip, and for treating tone as advisory rather than authoritative until
  accuracy is established.

The deterministic DSP fields are bit-stable by construction and do not have this problem.

### 1.3 Three labeled calls cannot validate anything

The provided set is 3 calls / 3.96 minutes. A single call moves any percentage by 33 points. There
is no held-out set, so every number in [validation-results.md](./validation-results.md) is a
sanity check on the harness, not evidence of quality. Per-class F1 and confusion matrices are
reported because the brief asks for them; at *n*=3 they are structurally degenerate.

This also disqualifies fine-tuning. With three examples, training would memorize them and produce
a misleadingly perfect training score with zero hidden-set evidence.

### 1.4 Speaker overlap is structurally undetectable in this audio

All three provided files decode as stereo with **channel correlation 1.000** — dual-mono mixes, not
separately recorded speakers. No independent per-channel energy exists, so the channel-based
heuristic has nothing to measure and conservatively returns `false`. Result: 1/3.

I could have scored 3/3 by correlating overlap with the noise metrics, since the two calls labeled
with overlap happen to be the two noisy ones. I did not, because that fits two data points, encodes
"noisy implies overlapping" as a rule, and breaks on any hidden-set call that is noisy with one
speaker. The honest 1/3 is preferable to a fragile 3/3. Confidence is reduced by 0.15 whenever
channel evidence is unavailable.

### 1.5 Unit cost depends on a variable the provider controls

Reasoning tokens bill at the output rate, and `thinkingLevel` is a ceiling the model fills at its
own discretion rather than a fixed budget. Measured at `HIGH`, one 35-second clip cost $0.032 per
audio-minute — over 10x the ceiling — while another clip in the same batch cost $0.0013.

The shipped configuration caps reasoning at `MINIMAL`, and three consecutive runs then used 0
reasoning tokens with cost varying under 8%. But the underlying exposure is structural: **a
provider-side behavior change could move unit cost without any change on our side.** Mitigations in
place are the cap, per-call cost instrumentation, and a displayed per-audio-minute figure. The
missing piece is an automated alert when any clip exceeds the ceiling; see
[cost-analysis.md](./cost-analysis.md#monitoring-recommendation).

### 1.6 Confidence is conservative, not calibrated

Confidence starts from the model's self-reported value and subtracts fixed penalties (0.15 for
absent overlap evidence, 0.05 for borderline noise), yielding 0.65–0.75 on the provided calls. The
raw model confidence was consistently high even when wrong, so passing it through would have been
misleading. But these penalties are hand-chosen, not fitted. **The number is directionally
sensible and not statistically meaningful** — it should not yet drive automated routing thresholds.

---

## 2. Failure modes by field

| Field | Fails when | Behavior |
| --- | --- | --- |
| `emotional_tone` | Sarcasm, cultural or language-specific affect norms, code-switching, very short clips, the agent being mistaken for the customer, or an ambiguous reference frame | Wrong label, plausible cited evidence |
| `emotional_intensity` | Genuinely mixed calls that escalate then resolve; a single label compresses a trajectory | Often defaults low |
| `background_noise_present` | Noise that starts or stops mid-call (median floor smooths it); noise spectrally similar to speech | Under-detection |
| `background_noise_type` | Any sound outside the small heuristic vocabulary | Nearest coarse description |
| `background_noise_severity` | Ratio sits near a threshold | Adjacent severity; confidence reduced |
| `audio_quality` | Codec artifacts and dropouts that are not clipping or low level | Reports `clear` |
| `speaker_overlap_present` | Mono or dual-mono source (all provided audio) | Conservative `false` |
| `long_silence_present` | Hold music or noise during dead air keeps frame energy up | Under-detection |

### Non-English and multilingual calls

`call_002` is largely Spanish. Whisper and Gemini both handle it, but the tone labels for
non-English affect are unvalidated, and cultural norms for what reads as "upset" differ. Any
production rollout across languages needs per-language validation rather than an assumption that
one taxonomy transfers.

### Operational failure modes

Handled with per-file isolation, so one bad clip never fails a batch: provider quota exhaustion,
model access denial, transient provider 503, non-Ogg files, empty files, files above 4MB, and
corrupt audio that fails to decode. Not handled: automatic retry (a failed clip must be
re-uploaded), and recordings long enough to approach the 60-second function timeout — see
[latency-analysis.md](./latency-analysis.md#batch-behavior-and-the-deployment-constraint).

### Scope limits taken knowingly

- **Ogg/Opus only.** The provided evaluation format. Decodes in-process via WASM with no FFmpeg
  dependency, which keeps deployment simple. Other formats are rejected with a clear message.
- **No database.** Batch state is ephemeral, which is also what keeps audio unpersisted. No job
  history or resumability.
- **Single shared login.** Appropriate for a trial; not a user-account system, no rate limiting on
  the login endpoint.
- **Sequential processing.** Honest progress reporting over throughput.

---

## 3. What I would fix first, in order

1. **Write the annotation guideline** (§4.1). Highest value per hour, and it unblocks everything
   else. Without it, no accuracy work is measurable.
2. **Add real diarization** to replace the dual-mono overlap heuristic (§4.2).
3. **Quantify tone stability** — five runs per clip, reported as a first-class metric instead of an
   anecdote (§4.3).
4. **Collect and label a few hundred calls** against the guideline (§4.4).
5. **Only then** train or calibrate a classifier head, and calibrate confidence (§4.5).

Note the ordering: every model-side improvement is downstream of the label definition. Reversing
this order is the most likely way to waste a month.

---

## 4. Next steps in detail

### 4.1 Annotation guideline — the actual blocker

The reference-frame test showed no single interpretation of "primary emotional tone" explains all
three provided labels. A guideline must resolve, with worked examples:

- **Which participant.** Customer only. How to identify them when roles are ambiguous, and what to
  do on transfers or three-party calls.
- **Which moment.** Peak emotion, dominant sustained state, or end-state after resolution? The
  provided labels are consistent with different choices on different calls, which is precisely the
  problem. This single decision is likely worth more accuracy than any model change.
- **The frustrated/upset boundary.** Both mean dissatisfaction; only escalation separates them.
  Needs audio exemplars, not prose.
- **When politeness is `satisfied` vs. `neutral`.** A calm, cooperative customer is currently
  ambiguous, and this pattern is common in service calls.
- **Whether words or delivery win** when they conflict — for example a polite sentence delivered
  with audible irritation.
- **A specific case to adjudicate:** `call_002` is labeled `neutral/medium`, and the customer
  audibly directs a vulgar insult at the agent in Spanish. Every reasoning-enabled configuration
  flagged this; one read it as `upset`. If `neutral` is correct here, that convention needs writing
  down, because it is not inferable.

Deliverable: a one-page guideline plus 10–20 labeled audio exemplars spanning the boundaries.

### 4.2 Diarization for speaker overlap

Replace the channel-energy heuristic with real speaker separation, then compute overlap from
speaker-labeled time ranges. This makes the field work on mono and dual-mono audio, and as a side
benefit it identifies the customer's turns — which directly helps §4.1 and lets the emotion
classifier be pointed at customer speech only. Candidates need screening against the cost ceiling;
the current $0.000757/audio-minute leaves roughly $0.0022 of headroom.

### 4.3 Measure variance properly

Run each clip 5 times, report modal prediction and disagreement rate per field. This turns the
stability problem from an anecdote into a metric, and it establishes the noise floor below which
configuration differences are meaningless. Cheap: ~$0.004 for the provided set.

### 4.4 Build a real validation set

- Several hundred calls, stratified across tone classes, languages, and audio conditions.
- At least two annotators on an overlapping subset, reporting **Cohen's kappa**. If humans do not
  agree, no model score means anything — this measurement should come before any model work.
- Splits held out **by customer and agent**, not by call, to prevent speaker leakage inflating
  results.
- Report macro-F1 per field with confidence intervals, plus the confusion matrix, on a set never
  used for prompt or threshold iteration.

### 4.5 Model work, once the above exists

- **Prompt and few-shot iteration** against the guideline. Cheapest option, and worth exhausting
  first. Few-shot exemplars were deliberately *not* used here: with three labeled calls they would
  be the entire validation set, guaranteeing overfitting.
- **Lightweight classifier head over a pretrained speech embedding.** Trains in minutes on a few
  hundred examples, keeps inference cost near zero, and is far more appropriate than fine-tuning a
  large model. This is where I would start, not with an LLM fine-tune.
- **Fine-tuning** only with a customer-attributed, gold-labeled set and a held-out test split.
- **Confidence calibration** measured as expected calibration error, so confidence can actually
  gate automated routing.
- **Re-screen specialist vocal-affect providers** (for example Hume) if the accuracy requirement
  justifies renegotiated pricing. Their published rates are currently an order of magnitude over
  the ceiling, but that is a commercial constraint, not a technical one.

### 4.6 Engineering hardening

Bounded concurrency for large batches, chunked handling of very long recordings, result caching per
clip (which also mitigates run-to-run variance), retry-failed-files in the dashboard, and
additional input formats if evaluation audio ever varies from Ogg/Opus.
