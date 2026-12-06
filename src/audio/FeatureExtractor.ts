export interface FrequencyBandV1 {
  readonly minHz: number;
  readonly maxHz: number;
}

export interface FeatureBandsV1 {
  readonly low: FrequencyBandV1;
  readonly mid: FrequencyBandV1;
  readonly high: FrequencyBandV1;
}

export interface AudioFeaturesV1 {
  readonly low: number;
  readonly mid: number;
  readonly high: number;
  readonly rms: number;
}

export interface FeatureExtractorOptions {
  readonly sampleRateHz?: number;
  readonly bands?: FeatureBandsV1;
}

export const DEFAULT_FEATURE_BANDS_V1: FeatureBandsV1 = Object.freeze({
  low: Object.freeze({ minHz: 35, maxHz: 180 }),
  mid: Object.freeze({ minHz: 180, maxHz: 2_500 }),
  high: Object.freeze({ minHz: 2_500, maxHz: 16_000 }),
});

const MINIMUM_FRAME_LENGTH = 32;

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function validateBand(band: FrequencyBandV1, label: string, nyquistHz: number): void {
  if (
    !Number.isFinite(band.minHz) ||
    !Number.isFinite(band.maxHz) ||
    band.minHz < 0 ||
    band.maxHz <= band.minHz ||
    band.maxHz > nyquistHz
  ) {
    throw new RangeError(`${label} must be a finite ordered band within Nyquist`);
  }
}

function validateBands(bands: FeatureBandsV1, nyquistHz: number): void {
  validateBand(bands.low, "low", nyquistHz);
  validateBand(bands.mid, "mid", nyquistHz);
  validateBand(bands.high, "high", nyquistHz);
  if (bands.low.maxHz > bands.mid.minHz || bands.mid.maxHz > bands.high.minHz) {
    throw new RangeError("feature bands must be ordered and non-overlapping");
  }
}

/**
 * Deterministic, dependency-free analysis for preview frames. The DFT only
 * evaluates bins covered by the three declared bands; source samples never
 * leave memory and no browser or native media engine is involved.
 */
export class FeatureExtractor {
  readonly #sampleRateHz: number;
  readonly #bands: FeatureBandsV1;

  constructor(options: FeatureExtractorOptions = {}) {
    this.#sampleRateHz = options.sampleRateHz ?? 48_000;
    if (!Number.isFinite(this.#sampleRateHz) || this.#sampleRateHz <= 0) {
      throw new RangeError("sampleRateHz must be finite and positive");
    }
    this.#bands = options.bands ?? DEFAULT_FEATURE_BANDS_V1;
    validateBands(this.#bands, this.#sampleRateHz / 2);
  }

  extract(samples: readonly number[]): AudioFeaturesV1 {
    if (samples.length < MINIMUM_FRAME_LENGTH) {
      throw new RangeError(`audio feature frames require at least ${MINIMUM_FRAME_LENGTH} samples`);
    }

    let squaredSampleSum = 0;
    let windowSum = 0;
    const windowed = new Float64Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index] as number;
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
        throw new RangeError(`sample ${index} must be finite and in the range -1..1`);
      }
      squaredSampleSum += sample * sample;
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (samples.length - 1));
      windowSum += window;
      windowed[index] = sample * window;
    }

    const measureBand = (band: FrequencyBandV1): number => {
      const firstBin = Math.max(1, Math.ceil((band.minHz * samples.length) / this.#sampleRateHz));
      const finalBinExclusive = Math.min(
        Math.ceil((band.maxHz * samples.length) / this.#sampleRateHz),
        Math.floor(samples.length / 2) + 1,
      );
      let power = 0;
      for (let bin = firstBin; bin < finalBinExclusive; bin += 1) {
        let real = 0;
        let imaginary = 0;
        const angularStep = (2 * Math.PI * bin) / samples.length;
        for (let index = 0; index < windowed.length; index += 1) {
          const value = windowed[index] as number;
          const angle = angularStep * index;
          real += value * Math.cos(angle);
          imaginary -= value * Math.sin(angle);
        }
        power += real * real + imaginary * imaginary;
      }
      return clampUnit(Math.sqrt((4 * power) / (windowSum * windowSum)));
    };

    return Object.freeze({
      low: measureBand(this.#bands.low),
      mid: measureBand(this.#bands.mid),
      high: measureBand(this.#bands.high),
      rms: clampUnit(Math.sqrt(squaredSampleSum / samples.length)),
    });
  }
}

export function bandDominanceDb(target: number, ...others: readonly number[]): number {
  const floor = 1e-12;
  const strongestOther = Math.max(floor, ...others);
  return 20 * Math.log10(Math.max(floor, target) / strongestOther);
}
