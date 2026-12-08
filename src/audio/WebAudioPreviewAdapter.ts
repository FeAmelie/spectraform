import type { PlaybackClockV1, PreviewPlaybackState } from "../core/contracts/audio-source.ts";
import {
  MAX_LOCAL_ASSET_CHUNK_BYTES,
  readLocalAssetChunk,
} from "../platform/tauri/localAssetChunkCommand.ts";
import {
  DIGEST_RECEIPT_SCHEMA_VERSION,
  type LocalSelection,
  type ProjectInvoker,
} from "../platform/tauri/projectCommand.ts";

export class WebAudioPreviewError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`WAV preview rejected: ${code}`);
    this.name = "WebAudioPreviewError";
    this.code = code;
  }
}

export interface WebAudioPreviewSnapshot {
  readonly state: PreviewPlaybackState;
  readonly positionSeconds: number;
  readonly durationSeconds: number;
  readonly ready: boolean;
}

type AudioContextFactory = () => AudioContext;
export const MAX_WAV_PREVIEW_BYTES = 256 * 1024 * 1024;

function defaultAudioContextFactory(): AudioContext {
  return new AudioContext();
}

function validWavSelection(selection: LocalSelection): boolean {
  const receipt = selection.digestReceipt;
  return (
    selection.kind === "wav" &&
    selection.schemaVersion === 1 &&
    Number.isSafeInteger(selection.size) &&
    selection.size > 0 &&
    selection.size <= MAX_WAV_PREVIEW_BYTES &&
    receipt?.schemaVersion === DIGEST_RECEIPT_SCHEMA_VERSION &&
    receipt.handle === selection.handle &&
    receipt.kind === "wav" &&
    /^[a-f\d]{64}$/.test(receipt.sha256)
  );
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const source = Uint8Array.from(bytes).buffer;
  const digest = await crypto.subtle.digest("SHA-256", source);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class WebAudioPreviewAdapter {
  readonly #clock: PlaybackClockV1;
  readonly #invoke?: ProjectInvoker;
  readonly #createAudioContext: AudioContextFactory;
  #context: AudioContext | undefined;
  #buffer: AudioBuffer | undefined;
  #source: AudioBufferSourceNode | undefined;

  constructor(
    clock: PlaybackClockV1,
    invoke?: ProjectInvoker,
    createAudioContext: AudioContextFactory = defaultAudioContextFactory,
  ) {
    this.#clock = clock;
    this.#invoke = invoke;
    this.#createAudioContext = createAudioContext;
  }

  get clock(): PlaybackClockV1 {
    return this.#clock;
  }

  snapshot(): WebAudioPreviewSnapshot {
    return Object.freeze({
      state: this.#clock.state,
      positionSeconds: this.#clock.positionSeconds,
      durationSeconds: this.#clock.durationSeconds,
      ready: this.#buffer !== undefined,
    });
  }

  async prepare(selection: LocalSelection): Promise<WebAudioPreviewSnapshot> {
    if (!validWavSelection(selection)) throw new WebAudioPreviewError("invalid_selection_receipt");
    const receipt = selection.digestReceipt!;
    const bytes = new Uint8Array(selection.size);
    let offset = 0;
    while (offset < selection.size) {
      const length = Math.min(MAX_LOCAL_ASSET_CHUNK_BYTES, selection.size - offset);
      const chunk = await readLocalAssetChunk(
        selection,
        receipt.sha256,
        offset,
        length,
        this.#invoke,
      );
      if (!chunk.ok) throw new WebAudioPreviewError(chunk.error);
      if (chunk.offset !== offset || chunk.totalSize !== selection.size) {
        throw new WebAudioPreviewError("invalid_chunk_sequence");
      }
      bytes.set(chunk.bytes, offset);
      offset += chunk.bytes.byteLength;
    }
    if ((await sha256(bytes)) !== receipt.sha256) {
      throw new WebAudioPreviewError("assembled_digest_mismatch");
    }

    const context = this.#context ?? this.#createAudioContext();
    const decoded = await context.decodeAudioData(bytes.slice().buffer);
    if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) {
      throw new WebAudioPreviewError("invalid_audio_duration");
    }
    this.#context = context;
    this.#tearDownSource();
    this.#buffer = decoded;
    this.#clock.stop();
    this.#clock.setDuration(decoded.duration);
    return this.snapshot();
  }

  async play(): Promise<WebAudioPreviewSnapshot> {
    const context = this.#requireContext();
    if (context.state === "suspended") await context.resume();
    const position = this.#clock.positionSeconds;
    const offset = position >= this.#clock.durationSeconds ? 0 : position;
    this.#tearDownSource();
    this.#startSource(offset);
    if (offset !== position) this.#clock.seek(offset);
    this.#clock.play();
    return this.snapshot();
  }

  pause(): WebAudioPreviewSnapshot {
    this.#clock.pause();
    this.#tearDownSource();
    return this.snapshot();
  }

  stop(): WebAudioPreviewSnapshot {
    this.#tearDownSource();
    this.#clock.stop();
    return this.snapshot();
  }

  seek(positionSeconds: number): WebAudioPreviewSnapshot {
    const wasPlaying = this.#clock.state === "playing";
    if (!wasPlaying) {
      this.#clock.seek(positionSeconds);
      return this.snapshot();
    }

    if (!Number.isFinite(positionSeconds) || positionSeconds < 0) {
      throw new RangeError("positionSeconds must be finite and non-negative");
    }
    const previousPosition = this.#clock.positionSeconds;
    const nextPosition = Math.min(positionSeconds, this.#clock.durationSeconds);
    this.#tearDownSource();
    try {
      this.#startSource(nextPosition);
      this.#clock.seek(nextPosition);
    } catch (error) {
      this.#tearDownSource();
      this.#clock.seek(previousPosition);
      try {
        this.#startSource(previousPosition);
      } catch {
        this.#tearDownSource();
        this.#clock.pause();
        this.#clock.seek(previousPosition);
      }
      throw error;
    }
    return this.snapshot();
  }

  async dispose(): Promise<void> {
    this.#tearDownSource();
    this.#clock.stop();
    this.#buffer = undefined;
    const context = this.#context;
    this.#context = undefined;
    if (context && context.state !== "closed") await context.close();
  }

  #requireContext(): AudioContext {
    if (!this.#context || !this.#buffer) throw new WebAudioPreviewError("audio_not_ready");
    return this.#context;
  }

  #startSource(offsetSeconds: number): void {
    const context = this.#requireContext();
    const source = context.createBufferSource();
    this.#source = source;
    source.buffer = this.#buffer!;
    source.onended = () => {
      if (this.#source !== source) return;
      this.#source = undefined;
      this.#clock.stop();
    };
    try {
      source.connect(context.destination);
      source.start(0, Math.min(offsetSeconds, this.#clock.durationSeconds));
    } catch (error) {
      this.#tearDownSource();
      throw error;
    }
  }

  #tearDownSource(): void {
    const source = this.#source;
    if (!source) return;
    this.#source = undefined;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // A one-shot source may already have ended; disconnection remains mandatory.
    }
    source.disconnect();
  }
}
