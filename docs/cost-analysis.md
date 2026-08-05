# Cost analysis

**Target:** under $0.003 per audio-minute.
**Measured for the shipped configuration:** **$0.000738 – $0.000793 per audio-minute** across three
consecutive runs — about 4x under the ceiling, and stable.

Every figure here is measured from instrumented runs using provider-reported token counts, not
estimated from published token-per-second averages. Cost is computed in
[`src/lib/pricing.ts`](../src/lib/pricing.ts) and reported per call in the API response and in the
dashboard.

---

## Headline result

| Approach | Cost per audio-minute | Ceiling | Status |
| --- | --- | --- | --- |
| **Direct Gemini audio (shipped)** | **$0.000738 – $0.000793** | $0.003 | under, ~4x margin |
| Groq Whisper → Gemini transcript | $0.003869 | $0.003 | **over cap, not used** |

Three consecutive runs over the three provided calls (3.964 audio-minutes): $0.000738, $0.000775,
$0.000793 per audio-minute. Total batch cost is about $0.003 for the whole set.

Per-clip figures from the run recorded in
[validation-results.md](./validation-results.md#measured-cost-and-latency-for-this-run):

| Clip | Duration | Cost | Cost per audio-minute |
| --- | --- | --- | --- |
| `call_001.ogg` | 30.9 s | $0.000611 | $0.001185 |
| `call_002.ogg` | 35.0 s | $0.000656 | $0.001127 |
| `call_003.ogg` | 171.9 s | $0.001656 | $0.000578 |

---

## The reasoning-token incident, and why depth is capped

This is the most important thing in this document, because it is a case where the honest measured
answer contradicted an earlier claim of mine.

The system originally requested reasoning at `thinkingLevel: HIGH`. **`thinkingLevel` is a ceiling
the model may fill as it chooses, not a fixed budget**, and reasoning tokens bill at the output
rate. Across runs the model's usage varied from 0 to thousands of tokens for identical input.

On one measured run at HIGH, the three-call batch cost **$0.005317 per audio-minute — 1.8x over the
ceiling.** Almost all of it came from a single clip:

| Clip | Duration | Reasoning tokens | Cost | Cost per audio-minute |
| --- | --- | --- | --- | --- |
| `call_001.ogg` | 30.9 s | low | $0.000646 | $0.001253 |
| `call_002.ogg` | 35.0 s | most of 7,205 | $0.018689 | **$0.032074** |
| `call_003.ogg` | 171.9 s | low | $0.001741 | $0.000608 |

A 35-second clip cost more than 10x the per-minute ceiling, while its neighbour in the same batch
cost $0.0013. An earlier run of the same configuration had used 0 reasoning tokens and reported a
comfortable 4x margin — so a single measurement would have been actively misleading, and my first
draft of this document was wrong because of exactly that.

**Conclusion: a hard cost ceiling is unenforceable when reasoning depth is uncapped.** The shipped
configuration therefore pins `thinkingLevel: MINIMAL`.

Nothing that makes the output auditable was lost. `customer_identification` and `evidence` are
**response-schema fields**, not reasoning traces, so the model still must identify the customer and
cite vocal delivery before emitting a label. Reasoning depth also showed no measured accuracy
benefit anywhere in the configuration sweep — see the
[technical memo](./technical-memo.md#4-approaches-tested-for-emotion). So capping it costs nothing
measurable and makes the budget guarantee real.

After capping, three consecutive runs used **0 reasoning tokens** each and produced identical
per-field accuracy, with cost varying by under 8%.

---

## Rates used

Gemini, USD per 1,000,000 tokens. Reasoning tokens bill at the **output** rate, which is why they
are added to output tokens rather than tracked separately for billing.

| Model | Input | Output |
| --- | --- | --- |
| `gemini-3.5-flash-lite` (shipped) | $0.30 | $2.50 |
| `gemini-3.5-flash` | $1.50 | $9.00 |
| `gemini-3.1-flash-lite` | $0.25 | $1.50 |
| `gemini-2.5-flash-lite` | $0.10 | $0.40 |

Groq speech-to-text, USD per hour of audio transcribed (used only by the comparison approach):

| Model | Rate | Per audio-minute |
| --- | --- | --- |
| `whisper-large-v3-turbo` (used) | $0.04/hour | $0.000667 |
| `whisper-large-v3` | $0.111/hour | $0.001850 |
| `distil-whisper` | $0.02/hour | $0.000333 |

Unknown models return `null` from the cost function rather than a guessed rate. An unverifiable
cost claim is worse than an explicit gap.

---

## Assumptions, stated explicitly

1. **Paid-tier list pricing, no volume discounts.** No committed-use or batch-API discounts are
   assumed. Google's Batch API is roughly half price for non-interactive work, so an offline
   backfill would cost materially less than the figures here.
2. **Audio tokenizes at ~25 tokens per second of audio.** This is *measured* from provider-reported
   `promptTokenCount`, not taken from documentation. Public guidance suggests ~32 tokens/second; the
   lower measured figure is what these numbers use, and it is why an early planning estimate was
   revised downward.
3. **Reasoning depth is capped at MINIMAL and measured at 0 tokens.** See the incident above. This
   is the assumption most likely to change silently if the model's behavior changes, which is why
   cost is instrumented per call rather than assumed.
4. **DSP is $0 marginal cost.** Decoding and analysis run in-process — no network call, no third
   party. This is genuinely free compute, not an accounting simplification.
5. **One API call per clip.** No retries in the measured figures. The reasoning fallback can add a
   second call only when a model rejects `thinkingLevel`, which does not occur with the pinned
   model.
6. **Hosting is excluded**, consistent with treating this as per-inference unit cost. On Vercel's
   free tier this workload sits within included usage; at volume, serverless compute for a
   ~5-second invocation per clip is small relative to inference but not zero.
7. **Cost per audio-minute is duration-weighted across the batch**, not an average of per-file
   rates, so long clips are not under-counted.

---

## Why short clips cost more per minute

Per-minute cost is not flat, because each call carries fixed overhead — the prompt and response
schema — independent of clip length. From the per-clip table above: the 31-second clip costs
$0.001185/audio-minute while the 172-second clip costs $0.000578, roughly **2x cheaper per minute**.

**This matters for capacity planning:** the 4x headroom is not uniform. It is widest on long calls
and narrowest on short ones. Extrapolating the fixed overhead, a population of ~10-second clips
would run near $0.002–0.003/audio-minute and could approach the ceiling. Worth knowing before
assuming the margin holds across all call-length distributions.

---

## Rejected configurations, and what they cost

Two configurations produced the most human-plausible emotion readings and were rejected on cost
alone:

| Configuration | Reasoning tokens (3 clips) | Cost per audio-minute | vs. ceiling |
| --- | --- | --- | --- |
| Audio + transcript + DSP fusion, Flash-Lite | 11,062 | $0.007835 | 2.6x over |
| Same fusion on Gemini 3.5 Flash | 2,681 | $0.010134 | 3.4x over |

The Flash variant breaches the cap mainly on base rates (5x input, 3.6x output); the Flash-Lite
fusion variant on reasoning volume. Both are documented in the
[technical memo](./technical-memo.md#4-approaches-tested-for-emotion) so the tradeoff is visible
rather than quietly dropped.

The transcript comparison approach costs $0.003869/audio-minute — over the ceiling — of which
$0.000667 is Whisper Turbo and the remainder Gemini text classification. It fails on cost *and*
delivers no accuracy benefit.

---

## Cost at volume

Shipped path, at $0.00077 per audio-minute:

| Monthly volume | Audio-minutes | Estimated cost |
| --- | --- | --- |
| 1,000 calls averaging 4 min | 4,000 | $3.08 |
| 10,000 calls averaging 4 min | 40,000 | $30.80 |
| 100,000 calls averaging 4 min | 400,000 | $308.00 |

At the $0.003 ceiling the same volumes would be permitted up to $12 / $120 / $1,200. The headroom
converts directly into either budget savings or room for a more capable model if accuracy work later
justifies one. That headroom is the practical argument for keeping the acoustic fields on free
deterministic DSP rather than paying an LLM to estimate them.

---

## Monitoring recommendation

Because provider-side behavior can change without notice, cost should be treated as a monitored
metric rather than a settled fact. The pipeline already reports `estimatedCostUsdPerAudioMinute` per
call, so the practical guardrail is to alert when any single clip exceeds the ceiling. The incident
above would have been caught immediately by such an alert, and was in fact caught only because this
figure is instrumented per call.

---

## Reproducing these numbers

```bash
npm run report:validation                      # regenerates the report incl. per-clip cost
npm run validate:pipeline                      # prints cost per audio-minute vs. ceiling
npm run validate:pipeline -- groq_transcript   # the over-cap comparison path
```

Each run prints total cost, cost per audio-minute, the ceiling, and an under/over verdict. Run it
more than once: single-run cost figures for LLM pipelines can be unrepresentative, which is the
lesson of the incident above.
