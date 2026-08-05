# Deployment

Target platform is Vercel, which is the shortest path to a public URL for a Next.js app. Nothing in
the code is Vercel-specific except the function timeout value.

---

## Prerequisites

- Node.js 24 or newer.
- A Gemini API key whose project has access to `gemini-3.5-flash-lite` and non-zero quota. This is
  worth verifying before deploying: an early build failed with `RESOURCE_EXHAUSTED` because the key
  belonged to a project with a zero free-tier quota for the model.
- A Groq API key, only if the transcript comparison approach should be selectable in the hosted
  dashboard.

## Environment variables

All five are required. Set them in the Vercel project for **Production** (and Preview, if used).

| Variable | Notes |
| --- | --- |
| `GEMINI_API_KEY` | Gemini API key. |
| `GROQ_API_KEY` | Only used by the comparison approach. |
| `DASHBOARD_USERNAME` | Shared login handed to AutoAce. |
| `DASHBOARD_PASSWORD` | Use a strong value; this is the only gate on the dashboard. |
| `DASHBOARD_SESSION_SECRET` | Long random string used to sign session cookies. Do not reuse the password. |

Generate a session secret:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

There are no optional variables. Model names, reasoning level, and provider rates are pinned in
source so a deployment setting cannot silently change the configuration the measured numbers were
produced with. See the [technical memo](./technical-memo.md#9-production-practicality).

---

## Deploy

```bash
git add -A
git commit -m "AutoAce voice tone and background noise trial"
git push -u origin main
```

Then either import the repository in the Vercel dashboard, or:

```bash
npx vercel          # preview deployment
npx vercel --prod   # production deployment
```

Framework detection, build command, and output settings need no changes. `next.config.ts` marks
`ogg-opus-decoder` as an external server package so its WASM binary is not bundled by the compiler.

### Runtime notes

- `/api/analyze` runs on the Node.js runtime, not Edge — it needs `node:crypto` and WASM decoding.
- `maxDuration` is set to 60 seconds in
  [`src/app/api/analyze/route.ts`](../src/app/api/analyze/route.ts). The platform default of 10
  seconds is **not** sufficient: the longest provided clip measures ~9.5 s of latency plus request
  overhead, and this would fail intermittently in production. 60 s is the Hobby-tier maximum.
- Request bodies are capped at 4.5MB on Vercel. The route rejects files above 4MB with a per-file
  error rather than letting the platform return an opaque 413. The provided clips are well under
  this (a 172-second Ogg/Opus file is a few hundred KB).
- Session cookies are `httpOnly`, `sameSite: lax`, and automatically `secure` in production.

---

## Post-deploy verification

Run this before handing over the URL. It is the same sequence used to verify the build locally.

1. **Auth is enforced.** Open the URL in a private window — it should redirect to `/login`.
   Unauthenticated `POST /api/analyze` must return 401, not process a file.
2. **Bad credentials rejected.** A wrong password returns 401 with no session cookie.
3. **Valid login works** and lands on `/dashboard`.
4. **Batch upload end to end.** Upload the provided `Samples` folder (three `.ogg` files plus
   `labels.csv`). All three should complete with no per-file errors.
5. **Longest clip succeeds.** Confirm `call_003.ogg` (172 s) completes — this is the case that
   fails on a 10-second timeout.
6. **Manifest validation.** Upload without `labels.csv` and confirm a clear message rather than a
   silent pass.
7. **Error isolation.** Include a non-`.ogg` file and confirm it produces a per-file error while the
   rest of the batch completes.
8. **Exports.** Download JSON and CSV; confirm original filenames are preserved and `result_json`
   contains exactly the nine required fields.
9. **Measured cost is displayed** and under the $0.003 ceiling in the results panel.
10. **Sign out** clears the session and `/dashboard` redirects to `/login`.

A local equivalent of steps 1–3 and 7 can be run with `curl` against `npm run dev`.

---

## Keeping it up through evaluation

- Vercel free-tier projects do not sleep, so the URL stays live without a keep-alive.
- Confirm the Gemini key retains quota for the evaluation window. Quota exhaustion surfaces as a
  clear per-file message rather than a crash, but it does block analysis.
- Do not rotate `DASHBOARD_SESSION_SECRET` during the window; it invalidates active sessions.
- If a redeploy is needed, re-run the verification checklist above.

## Rollback

Vercel keeps prior deployments. Promote the last known-good one from the project's Deployments tab;
no database migration or state cleanup is involved, since the app holds no persistent state.
