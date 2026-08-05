'use client';

import JSZip from 'jszip';
import { ChangeEvent, useEffect, useRef, useState } from 'react';

type Approach = 'direct_gemini' | 'groq_transcript';
type UploadedFile = { name: string; file: File };
type Evidence = { customer_identification?: string; evidence?: string };
type Telemetry = {
  emotionModel?: string;
  totalLatencyMs?: number;
  thoughtTokens?: number;
  estimatedCostUsdPerAudioMinute?: number | null;
  audioDurationSeconds?: number;
};
type Result = {
  filename: string;
  result?: Record<string, unknown>;
  evidence?: Evidence;
  telemetry?: Telemetry;
  error?: string;
};

/**
 * Reads the manifest's name column. Strips a UTF-8 BOM because spreadsheet tools add one when
 * saving CSV, which would otherwise fail the exact header check.
 */
function parseManifestNames(text: string): string[] {
  const rows = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (rows.shift()?.trim() !== 'name,result_json') {
    throw new Error('labels.csv must have name,result_json columns.');
  }
  return rows
    .map((row) => (row.includes(',') ? row.slice(0, row.indexOf(',')) : row).trim())
    .filter(Boolean);
}

/**
 * Aggregates per-file telemetry into the batch figures the memo quotes. Cost is reported as
 * null when any component's rate is unknown, so an unverified number is never displayed.
 */
function summarizeMeasurements(results: Result[]) {
  const telemetry = results
    .map((item) => item.telemetry)
    .filter((item): item is Telemetry => Boolean(item && item.audioDurationSeconds));
  if (telemetry.length === 0) return null;

  const audioMinutes = telemetry.reduce((sum, item) => sum + (item.audioDurationSeconds ?? 0), 0) / 60;
  if (audioMinutes <= 0) return null;

  const latencyMs = telemetry.reduce((sum, item) => sum + (item.totalLatencyMs ?? 0), 0);
  const perMinuteCosts = telemetry.map((item) => item.estimatedCostUsdPerAudioMinute);
  const costPerMinute = perMinuteCosts.some((cost) => cost === null || cost === undefined)
    ? null
    : telemetry.reduce(
        (sum, item) =>
          sum + (item.estimatedCostUsdPerAudioMinute ?? 0) * ((item.audioDurationSeconds ?? 0) / 60),
        0,
      ) / audioMinutes;

  return {
    latencySeconds: (latencyMs / 1000 / audioMinutes).toFixed(2),
    costPerMinute,
  };
}

function download(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click();
  URL.revokeObjectURL(url);
}

export default function DashboardClient() {
  const directoryRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<UploadedFile[]>([]);
  const [manifestNames, setManifestNames] = useState<string[]>([]);
  const [approach, setApproach] = useState<Approach>('direct_gemini');
  const [message, setMessage] = useState('Choose a folder or ZIP containing OGG clips and labels.csv.');
  const [processing, setProcessing] = useState(false);
  const [completed, setCompleted] = useState(0);
  const [results, setResults] = useState<Result[]>([]);

  useEffect(() => { directoryRef.current?.setAttribute('webkitdirectory', ''); }, []);

  async function loadFiles(input: FileList | null) {
    if (!input) return;
    const selected = Array.from(input);
    const zip = selected.find((file) => file.name.toLowerCase().endsWith('.zip'));
    let entries: UploadedFile[];
    if (zip) {
      const archive = await JSZip.loadAsync(zip);
      entries = await Promise.all(Object.values(archive.files).filter((entry) => !entry.dir).map(async (entry) => ({ name: entry.name.split('/').pop() ?? entry.name, file: new File([await entry.async('blob')], entry.name.split('/').pop() ?? entry.name) })));
    } else {
      entries = selected.map((file) => ({ name: file.name, file }));
    }
    const manifest = entries.find((entry) => entry.name === 'labels.csv');
    const audio = entries.filter((entry) => entry.name.toLowerCase().endsWith('.ogg'));
    try { setManifestNames(manifest ? parseManifestNames(await manifest.file.text()) : []); }
    catch (error) { setManifestNames([]); setMessage(error instanceof Error ? error.message : 'Could not read labels.csv.'); }
    setFiles(audio); setResults([]); setCompleted(0);
    setMessage(`${audio.length} OGG clips found${manifest ? ' with labels.csv.' : '; labels.csv is missing.'}`);
  }

  async function processBatch() {
    const fileNames = new Set(files.map((file) => file.name));
    const missing = manifestNames.filter((name) => !fileNames.has(name));
    const unmatched = files.filter((file) => manifestNames.length > 0 && !manifestNames.includes(file.name));
    if (files.length === 0) return setMessage('Choose at least one OGG audio file.');
    if (manifestNames.length === 0) return setMessage('labels.csv is required for this evaluation workflow.');
    if (missing.length || unmatched.length) return setMessage(`Batch mismatch: missing ${missing.join(', ') || 'none'}; unmatched ${unmatched.map((file) => file.name).join(', ') || 'none'}.`);

    setProcessing(true); setCompleted(0); setResults([]); setMessage('Processing files sequentially. Audio is not persisted.');
    const nextResults: Result[] = [];
    for (const entry of files) {
      const form = new FormData(); form.set('file', entry.file); form.set('approach', approach);
      try {
        const response = await fetch('/api/analyze', { method: 'POST', body: form });
        const body = await response.json() as Result;
        nextResults.push(body);
      } catch {
        nextResults.push({ filename: entry.name, error: 'Network error while processing this file.' });
      }
      setResults([...nextResults]); setCompleted(nextResults.length);
    }
    setMessage('Batch complete. Download results or choose another batch.'); setProcessing(false);
  }

  function exportJson() { download('autoace-results.json', JSON.stringify(results, null, 2), 'application/json'); }
  function exportCsv() {
    // Every field is escaped, not just result_json: provider error messages contain quotes and
    // would otherwise produce a malformed CSV.
    const escape = (value: string) => `"${value.replaceAll('"', '""')}"`;
    const rows = [
      ['name', 'result_json', 'error'],
      ...results.map((item) => [item.filename, item.result ? JSON.stringify(item.result) : '', item.error ?? '']),
    ];
    download('autoace-results.csv', rows.map((row) => row.map(escape).join(',')).join('\n'), 'text/csv');
  }
  async function logout() { await fetch('/api/auth/logout', { method: 'POST' }); window.location.assign('/login'); }

  const measured = summarizeMeasurements(results);

  return <main className="dashboard"><header><div><p className="eyebrow">AUTOACE AI</p><h1>Call analysis batch</h1><p>Results are processed in-memory and not stored by this dashboard.</p></div><button className="secondary" onClick={logout}>Sign out</button></header><section className="panel"><h2>1. Upload evaluation batch</h2><p>Choose a folder or ZIP containing OGG clips and a root-level <code>labels.csv</code>.</p><div className="upload-row"><label className="file-button">Choose folder<input ref={directoryRef} type="file" multiple onChange={(event: ChangeEvent<HTMLInputElement>) => void loadFiles(event.target.files)} /></label><label className="file-button">Choose ZIP<input type="file" accept=".zip" onChange={(event) => void loadFiles(event.target.files)} /></label></div><p className="status">{message}</p>{files.length > 0 && <p>{files.length} clips queued · {manifestNames.length} manifest rows</p>}</section><section className="panel"><h2>2. Select emotion approach</h2><p className="hint">Your selection is sent with this batch; no environment-variable change is required.</p><div className="approach-grid"><label className={`approach-card ${approach === 'direct_gemini' ? 'selected' : ''}`}><input type="radio" name="approach" checked={approach === 'direct_gemini'} onChange={() => setApproach('direct_gemini')} /><span><strong>Direct Gemini audio (default)</strong><small><b>Flow:</b> audio → Gemini 3.5 Flash-Lite with reasoning enabled, citing the customer and their vocal delivery before labeling; local DSP supplies every acoustic field.</small><small><b>Measured:</b> $0.00077 per audio-minute against a $0.003 ceiling, ~5-7s per audio-minute. Acoustic fields matched 3/3 on the provided labels; emotional tone matched 0-1 of 3 and varied between identical runs.</small><small><b>Data:</b> audio is sent to Gemini for inference only and is not stored by this dashboard.</small></span></label><label className={`approach-card ${approach === 'groq_transcript' ? 'selected' : ''}`}><input type="radio" name="approach" checked={approach === 'groq_transcript'} onChange={() => setApproach('groq_transcript')} /><span><strong>Groq Whisper → Gemini transcript (comparison)</strong><small><b>Flow:</b> audio → Groq Whisper transcription → Gemini text classification on words alone, with no access to vocal prosody; local DSP supplies every acoustic field.</small><small><b>Measured:</b> tested and not adopted, for two reasons. It reproduced the same tone misclassifications as the audio path, so transcription alone does not resolve them, and at $0.00387 per audio-minute it exceeds the $0.003 ceiling once Whisper Turbo ($0.04/hour) and reasoning tokens are counted. Kept selectable for transparent comparison. Requires GROQ_API_KEY.</small><small><b>Data:</b> audio is sent to Groq, then the in-memory transcript to Gemini. Neither is stored by this dashboard.</small></span></label></div><p className="hint">Both approaches are retained for transparent comparison. Neither is represented as validated beyond the three supplied labeled calls.</p><button onClick={() => void processBatch()} disabled={processing}>{processing ? `Processing ${completed}/${files.length}…` : 'Analyze batch'}</button></section>

  <section className="panel">
    <div className="results-head">
      <div>
        <h2>3. Results</h2>
        <p>{completed}/{files.length} complete</p>
      </div>
      <div>
        {results.length > 0 && <><button className="secondary" onClick={exportJson}>JSON</button><button className="secondary" onClick={exportCsv}>CSV</button></>}
      </div>
    </div>
    {measured && <p className="status">Measured this batch: {measured.latencySeconds}s per audio-minute{measured.costPerMinute === null ? ', cost unknown for one or more components' : `, $${measured.costPerMinute.toFixed(6)} per audio-minute against a $0.003 ceiling`}.</p>}
    {results.length === 0 ? <p>No results yet.</p> : <div className="table-wrap"><table>
      <thead><tr><th>File</th><th>Tone</th><th>Intensity</th><th>Noise</th><th>Quality</th><th>Overlap</th><th>Silence</th><th>Confidence</th><th>Why this label</th><th>Error</th></tr></thead>
      <tbody>{results.map((item, index) => {
        const result = item.result;
        // Nested folders and ZIPs can yield repeated basenames, so the index keeps keys unique.
        return <tr key={`${item.filename}-${index}`}>
          <td>{item.filename}</td>
          <td>{String(result?.emotional_tone ?? '—')}</td>
          <td>{String(result?.emotional_intensity ?? '—')}</td>
          <td>{String(result?.background_noise_severity ?? '—')}</td>
          <td>{String(result?.audio_quality ?? '—')}</td>
          <td>{String(result?.speaker_overlap_present ?? '—')}</td>
          <td>{String(result?.long_silence_present ?? '—')}</td>
          <td>{String(result?.confidence ?? '—')}</td>
          <td>{item.evidence?.evidence
            ? <details><summary>Evidence</summary><p className="hint"><b>Customer:</b> {item.evidence.customer_identification}</p><p className="hint"><b>Cited delivery:</b> {item.evidence.evidence}</p>{item.telemetry && <p className="hint"><b>Model:</b> {item.telemetry.emotionModel} · {item.telemetry.totalLatencyMs}ms · {item.telemetry.thoughtTokens} reasoning tokens</p>}</details>
            : '—'}</td>
          <td className="error">{item.error ?? ''}</td>
        </tr>;
      })}</tbody>
    </table></div>}
  </section></main>;
}
