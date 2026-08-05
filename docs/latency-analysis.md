# Latency analysis

**Measured for the shipped configuration:** **4.65 – 5.23 seconds per audio-minute** across three
consecutive runs, sequential processing.

All figures are wall-clock, instrumented per call in
[`src/lib/call-analysis.ts`](../src/lib/call-analysis.ts) and reported in the API response and the
dashboard. They include local Ogg/Opus decoding, DSP analysis, the provider round-trip, and result
merging.

---

## Headline numbers

| Measure | Value |
| --- | --- |
| Per audio-minute (shipped path) | 4.65 – 5.23 s across three runs |
| Three-call batch (3.964 audio-minutes) | 18.4 – 20.7 s total |
| Real-time factor | ~12x faster than playback |

The pipeline processes roughly twelve minutes of audio per minute of wall-clock time on a single
sequential worker.

---

## Per-clip breakdown

From the run recorded in
[validation-results.md](./validation-results.md#measured-cost-and-latency-for-this-run), all three
clips in one batch:

| Clip | Audio duration | Total latency | Latency per audio-minute |
| --- | --- | --- | --- |
| `call_001.ogg` | 30.9 s | 6.03 s | 11.69 s |
| `call_002.ogg` | 35.0 s | 3.02 s | 5.19 s |
| `call_003.ogg` | 171.9 s | 9.38 s | 3.27 s |

**Latency scales far better than linearly with clip length.** The 172-second clip takes only ~1.6x
the wall-clock time of the 31-second clip despite being 5.5x longer, so per-audio-minute latency
improves by 3.6x as clips get longer. Most of the per-call cost is fixed: connection setup, prompt
processing, and response generation. This is the same fixed-overhead effect that makes short clips
more expensive per minute in the
[cost analysis](./cost-analysis.md#why-short-clips-cost-more-per-minute), seen from the time side.

Note that per-clip latency is also the noisiest measurement here — it depends on provider-side
queueing. `call_002` measured 3.02 s in this run and over 20 s in an earlier run that used heavy
reasoning, which is one more reason the shipped configuration caps reasoning depth.

Practical consequence: **per-clip latency is the number to plan against, not per-minute.** Expect
roughly 5–10 seconds per clip largely regardless of length in this duration range.

---

## Where the time goes

| Stage | Share | Notes |
| --- | --- | --- |
| Gemini API round-trip | >95% | Dominant. Includes audio upload and inference. |
| Local Ogg/Opus decode + DSP | <1% | Measured at ~2 ms of a 6,169 ms request on `call_001`. |
| Merge, confidence, serialization | negligible | Pure arithmetic. |

The deterministic half is effectively free in time as well as money. It also runs *concurrently*
with the provider call via `Promise.all`, so its cost is hidden entirely behind network latency —
the DSP fields add no wall-clock time to a request at all.

Variance between runs is provider-side: inference queueing and model-chosen reasoning depth. The
local half is stable.

---

## Comparison approach

| Approach | Latency per audio-minute |
| --- | --- |
| Direct Gemini audio (shipped) | 4.65 – 5.23 s |
| Groq Whisper → Gemini transcript | 5.41 s |

The transcript path is only slightly slower despite making **two** sequential provider calls, since
Groq's transcription is very fast (a large real-time speed factor) and the follow-up text
classification is cheaper to process than audio. Latency was therefore never the reason this path
was rejected — it was rejected on cost and lack of accuracy benefit. See the
[technical memo](./technical-memo.md#7-provider-selection-and-the-stopping-rule).

---

## Batch behavior and the deployment constraint

The dashboard processes files **sequentially**, one request per clip, so progress reflects actual
completions and a single failure isolates to one file. For a batch of *n* clips, expect roughly
`n × 5–10 s`. A 50-clip batch is therefore ~4–8 minutes.

**A real constraint worth naming:** the serverless function timeout is set to 60 seconds
(`maxDuration` in [`src/app/api/analyze/route.ts`](../src/app/api/analyze/route.ts)). The platform
default is 10 seconds, which the 172-second clip already exceeds at ~9.5 s of measured latency plus
overhead — this would have failed in production and was caught during pre-submission review. At 60
seconds the headroom is roughly 6x over the worst measured clip, but a very long recording (say 30+
minutes) could approach it. That is a known scaling boundary, not a present defect.

### If this needed to be faster

Sequential processing is a deliberate choice for a trial: it keeps progress reporting honest and
avoids provider rate limits during evaluation. Concrete options, in order of effort:

1. **Bounded client-side concurrency** (3–5 in flight). Near-linear speedup on batches; the main
   risk is provider rate limiting, which is why it is not on by default.
2. **Chunked processing of very long recordings**, which would also remove the function-timeout
   boundary above.
3. **A queue with a webhook or polling UI** for genuinely large batches, so no single HTTP request
   holds the work. This is the correct production shape, and out of scope here since it needs
   persistence that the current no-database design deliberately avoids.

---

## Reproducing these numbers

```bash
npm run validate:pipeline                      # prints total and per-audio-minute latency
npm run validate:pipeline -- groq_transcript   # comparison path, incl. ASR latency
npm run report:validation                      # regenerates the report with latency included
```

Per-file latency and the model used are also visible per row in the dashboard under "Why this
label", and in the JSON export under `telemetry`.
