import type { PlaybackClockV1, PreviewPlaybackState } from "../core/contracts/audio-source.ts";
import { CONTRACT_VERSION_V1 } from "../core/contracts/version.ts";

export type MonotonicSeconds = () => number;

function defaultMonotonicSeconds(): number {
  return performance.now() / 1_000;
}

function finiteNonNegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and non-negative`);
  }
  return value;
}

export class PlaybackClock implements PlaybackClockV1 {
  readonly contractVersion = CONTRACT_VERSION_V1;
  readonly #now: MonotonicSeconds;
  #state: PreviewPlaybackState = "stopped";
  #durationSeconds = 0;
  #positionAtAnchor = 0;
  #anchorTime = 0;

  constructor(now: MonotonicSeconds = defaultMonotonicSeconds) {
    this.#now = now;
  }

  get state(): PreviewPlaybackState {
    return this.#state;
  }

  get durationSeconds(): number {
    return this.#durationSeconds;
  }

  get positionSeconds(): number {
    if (this.#state !== "playing") return this.#positionAtAnchor;
    const elapsed = Math.max(0, this.#now() - this.#anchorTime);
    return Math.min(this.#durationSeconds, this.#positionAtAnchor + elapsed);
  }

  setDuration(durationSeconds: number): void {
    this.#durationSeconds = finiteNonNegative(durationSeconds, "durationSeconds");
    this.#positionAtAnchor = Math.min(this.positionSeconds, this.#durationSeconds);
    if (this.#state === "playing") this.#anchorTime = this.#now();
  }

  play(): void {
    if (this.#state === "playing" || this.#durationSeconds === 0) return;
    if (this.#positionAtAnchor >= this.#durationSeconds) this.#positionAtAnchor = 0;
    this.#anchorTime = this.#now();
    this.#state = "playing";
  }

  pause(): void {
    if (this.#state !== "playing") return;
    this.#positionAtAnchor = this.positionSeconds;
    this.#state = "paused";
  }

  stop(): void {
    this.#state = "stopped";
    this.#positionAtAnchor = 0;
    this.#anchorTime = 0;
  }

  seek(positionSeconds: number): void {
    const requested = finiteNonNegative(positionSeconds, "positionSeconds");
    this.#positionAtAnchor = Math.min(requested, this.#durationSeconds);
    if (this.#state === "playing") this.#anchorTime = this.#now();
  }
}
