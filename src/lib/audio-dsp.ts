import { OggOpusDecoder } from 'ogg-opus-decoder';

export type NoiseSeverity = 'none' | 'low' | 'medium' | 'high';
export type AudioQuality = 'clear' | 'slightly_impaired' | 'severely_impaired';

export interface DspAnalysis {
  background_noise_present: boolean;
  background_noise_type: string;
  background_noise_severity: NoiseSeverity;
  audio_quality: AudioQuality;
  speaker_overlap_present: boolean;
  long_silence_present: boolean;
  diagnostics: {
    durationSeconds: number;
    sampleRate: number;
    channelCount: number;
    noiseFloorRms: number;
    speechRms: number;
    noiseToSpeechRatio: number;
    spectralFlatness: number;
    clippingFraction: number;
    longestSilenceSeconds: number;
    stereoCorrelation: number | null;
    simultaneousSpeechFraction: number | null;
  };
}

interface AnalysisFrame {
  monoRms: number;
  channelRms: number[];
}

const FRAME_SECONDS = 0.02;
const LONG_SILENCE_SECONDS = 10;
const EPSILON = 1e-12;

function percentile(values: number[], quantile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * quantile)));
  return sorted[index] ?? 0;
}

function rms(samples: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let index = start; index < end; index += 1) sum += samples[index]! ** 2;
  return Math.sqrt(sum / Math.max(1, end - start));
}

function mixToMono(channels: Float32Array[]): Float32Array {
  const sampleCount = channels[0]?.length ?? 0;
  const mono = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    let total = 0;
    for (const channel of channels) total += channel[index] ?? 0;
    mono[index] = total / channels.length;
  }
  return mono;
}

function createFrames(mono: Float32Array, channels: Float32Array[], sampleRate: number): AnalysisFrame[] {
  const frameSize = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frames: AnalysisFrame[] = [];
  for (let start = 0; start < mono.length; start += frameSize) {
    const end = Math.min(mono.length, start + frameSize);
    if (end - start < frameSize / 2) continue;
    frames.push({
      monoRms: rms(mono, start, end),
      channelRms: channels.map((channel) => rms(channel, start, end)),
    });
  }
  return frames;
}

function spectralFlatness(mono: Float32Array, sampleRate: number): number {
  const windowSize = 256;
  const hopSize = Math.max(windowSize, Math.round(sampleRate * 0.5));
  if (mono.length < windowSize) return 0;
  const values: number[] = [];
  for (let start = 0; start + windowSize <= mono.length; start += hopSize) {
    let logPowerSum = 0;
    let powerSum = 0;
    for (let bin = 1; bin < windowSize / 2; bin += 1) {
      let real = 0;
      let imaginary = 0;
      for (let sample = 0; sample < windowSize; sample += 1) {
        const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * sample) / (windowSize - 1));
        const angle = (2 * Math.PI * bin * sample) / windowSize;
        const value = mono[start + sample]! * window;
        real += value * Math.cos(angle);
        imaginary -= value * Math.sin(angle);
      }
      const power = real * real + imaginary * imaginary + EPSILON;
      powerSum += power;
      logPowerSum += Math.log(power);
    }
    const binCount = windowSize / 2 - 1;
    values.push(Math.exp(logPowerSum / binCount) / (powerSum / binCount));
  }
  return percentile(values, 0.5);
}

function clippingFraction(mono: Float32Array): number {
  let clipped = 0;
  for (const sample of mono) if (Math.abs(sample) >= 0.99) clipped += 1;
  return clipped / Math.max(1, mono.length);
}

function stereoCorrelation(channels: Float32Array[]): number | null {
  if (channels.length < 2 || !channels[0] || !channels[1]) return null;
  const [left, right] = channels as [Float32Array, Float32Array];
  const stride = Math.max(1, Math.floor(left.length / 20_000));
  let leftSum = 0;
  let rightSum = 0;
  let leftSquareSum = 0;
  let rightSquareSum = 0;
  let productSum = 0;
  let count = 0;
  for (let index = 0; index < left.length; index += stride) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    leftSum += leftValue;
    rightSum += rightValue;
    leftSquareSum += leftValue * leftValue;
    rightSquareSum += rightValue * rightValue;
    productSum += leftValue * rightValue;
    count += 1;
  }
  const covariance = productSum - (leftSum * rightSum) / count;
  const leftVariance = leftSquareSum - (leftSum * leftSum) / count;
  const rightVariance = rightSquareSum - (rightSum * rightSum) / count;
  return covariance / Math.sqrt(Math.max(EPSILON, leftVariance * rightVariance));
}

function classifyNoiseType(noiseFloorRms: number, noiseToSpeechRatio: number, flatness: number): string {
  if (noiseFloorRms >= 0.015 && noiseToSpeechRatio >= 0.12) return 'sharp static';
  if (noiseToSpeechRatio >= 0.06 && flatness < 0.25) return 'television or background speech';
  if (flatness >= 0.65) return 'broadband static';
  return 'background ambience';
}

function classifyNoiseSeverity(noiseToSpeechRatio: number): Exclude<NoiseSeverity, 'none'> {
  if (noiseToSpeechRatio >= 0.4) return 'high';
  if (noiseToSpeechRatio >= 0.06) return 'medium';
  return 'low';
}

function classifyAudioQuality(clipping: number, speechRms: number): AudioQuality {
  if (clipping >= 0.005 || speechRms < 0.005) return 'severely_impaired';
  if (clipping >= 0.0005 || speechRms < 0.015) return 'slightly_impaired';
  return 'clear';
}

/**
 * Computes deterministic acoustic fields from decoded PCM. Noise and overlap remain
 * heuristics; this is not diarization or sound-event-model output.
 */
export function analyzePcm(channels: Float32Array[], sampleRate: number): DspAnalysis {
  if (channels.length === 0 || channels[0]?.length === 0) {
    throw new Error('Cannot analyze empty PCM audio.');
  }

  const mono = mixToMono(channels);
  const frames = createFrames(mono, channels, sampleRate);
  const frameEnergies = frames.map((frame) => frame.monoRms);
  const speechRms = percentile(frameEnergies, 0.85);
  // A median floor captures persistent TV/static beds while ignoring brief true silence.
  const noiseFloorRms = percentile(frameEnergies, 0.5);
  const silenceThreshold = Math.max(0.003, Math.min(0.012, speechRms * 0.12));
  const flatness = spectralFlatness(mono, sampleRate);
  const clipping = clippingFraction(mono);
  const noiseToSpeechRatio = noiseFloorRms / Math.max(speechRms, EPSILON);

  let longestSilentFrames = 0;
  let silentFrames = 0;
  for (const frame of frames) {
    if (frame.monoRms < silenceThreshold) {
      silentFrames += 1;
      longestSilentFrames = Math.max(longestSilentFrames, silentFrames);
    } else {
      silentFrames = 0;
    }
  }
  const longestSilenceSeconds = longestSilentFrames * FRAME_SECONDS;

  const correlation = stereoCorrelation(channels);
  let simultaneousSpeechFraction: number | null = null;
  let speakerOverlapPresent = false;
  if (channels.length >= 2 && correlation !== null && correlation < 0.92) {
    const leftFrames = frames.map((frame) => frame.channelRms[0] ?? 0);
    const rightFrames = frames.map((frame) => frame.channelRms[1] ?? 0);
    const leftThreshold = Math.max(0.006, percentile(leftFrames, 0.75) * 0.2);
    const rightThreshold = Math.max(0.006, percentile(rightFrames, 0.75) * 0.2);
    const simultaneousFrames = frames.filter(
      (frame) => (frame.channelRms[0] ?? 0) >= leftThreshold && (frame.channelRms[1] ?? 0) >= rightThreshold,
    ).length;
    simultaneousSpeechFraction = simultaneousFrames / Math.max(1, frames.length);
    speakerOverlapPresent = simultaneousSpeechFraction >= 0.08;
  }

  const backgroundNoisePresent = noiseFloorRms >= 0.002 && noiseToSpeechRatio >= 0.06;
  return {
    background_noise_present: backgroundNoisePresent,
    background_noise_type: backgroundNoisePresent
      ? classifyNoiseType(noiseFloorRms, noiseToSpeechRatio, flatness)
      : '',
    background_noise_severity: backgroundNoisePresent
      ? classifyNoiseSeverity(noiseToSpeechRatio)
      : 'none',
    audio_quality: classifyAudioQuality(clipping, speechRms),
    speaker_overlap_present: speakerOverlapPresent,
    long_silence_present: longestSilenceSeconds >= LONG_SILENCE_SECONDS,
    diagnostics: {
      durationSeconds: mono.length / sampleRate,
      sampleRate,
      channelCount: channels.length,
      noiseFloorRms,
      speechRms,
      noiseToSpeechRatio,
      spectralFlatness: flatness,
      clippingFraction: clipping,
      longestSilenceSeconds,
      stereoCorrelation: correlation,
      simultaneousSpeechFraction,
    },
  };
}

/** Decodes an Ogg Opus clip locally, then applies deterministic DSP analysis. */
export async function analyzeOggOpus(audio: Buffer): Promise<DspAnalysis> {
  const decoder = new OggOpusDecoder();
  try {
    await decoder.ready;
    const decoded = await decoder.decodeFile(
      new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength),
    );
    if (decoded.samplesDecoded === 0 || decoded.channelData.length === 0) {
      throw new Error('Ogg Opus decoder returned no PCM samples.');
    }
    return analyzePcm(decoded.channelData, decoded.sampleRate);
  } finally {
    decoder.free();
  }
}
