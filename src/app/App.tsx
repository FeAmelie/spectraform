import { useEffect, useState } from "preact/hooks";

import { FeatureExtractor, type AudioFeaturesV1 } from "../audio/FeatureExtractor.ts";
import {
  WebAudioPreviewAdapter,
  WebAudioPreviewError,
  type WebAudioPreviewSnapshot,
} from "../audio/WebAudioPreviewAdapter.ts";
import {
  loadSafeSvgDocument,
  SvgSafetyError,
  type SafeSvgDocumentV1,
} from "../import/SvgSafety.ts";
import { SliceMapping, type SliceMappingStateV1 } from "../mapping/SliceMapping.ts";
import {
  MAX_LOCAL_ASSET_CHUNK_BYTES,
  readLocalAssetChunk,
} from "../platform/tauri/localAssetChunkCommand.ts";
import {
  selectOneLocalFile,
  type LocalSelection,
  type LocalSelectionContext,
} from "../platform/tauri/projectCommand";
import { createAudioControlSnapshotV1 } from "../core/contracts/control-snapshot.ts";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { DebugSlot } from "../ui/debug/DebugSlot";
import {
  createRecoveryIssue,
  ImportPanel,
  type RecoveryIssue,
  type RecoveryIssueCode,
} from "../ui/import/ImportPanel.tsx";
import { Stage } from "../ui/stage/Stage";
import { AppStatus } from "../ui/status/AppStatus";
import { PlaybackBar, type SliceReactionView } from "../ui/status/PlaybackBar.tsx";
import { RenderGraph } from "../visual/RenderGraph.ts";
import { RuntimeContextStore } from "./runtime/RuntimeContextStore.ts";
import {
  createReviewExport,
  type ExportManifestV1,
  type ReviewExportProgress,
} from "../export/ReviewExport.ts";
import { ExportPanel, type ReviewExportOptions } from "../ui/export/ExportPanel.tsx";

const EMPTY_AUDIO_SNAPSHOT: WebAudioPreviewSnapshot = Object.freeze({
  state: "stopped",
  positionSeconds: 0,
  durationSeconds: 0,
  ready: false,
});
const FEATURE_FRAME_SAMPLES = 2048;
const REACTION_RENDER_SIZE = 24;

function RuntimeShell() {
  const shouldSimulateError = new URLSearchParams(window.location.search).has("simulate-error");
  const [selections, setSelections] = useState<LocalSelectionContext>(Object.freeze({}));
  const [pendingKind, setPendingKind] = useState<"svg" | "wav" | null>(null);
  const [recoveryIssue, setRecoveryIssue] = useState<RecoveryIssue | null>(null);
  const [svgDocument, setSvgDocument] = useState<SafeSvgDocumentV1 | null>(null);
  const [runtimeStore] = useState(() => new RuntimeContextStore());
  const [audioPreview] = useState(() => new WebAudioPreviewAdapter(runtimeStore.playbackClock));
  const [audioSnapshot, setAudioSnapshot] = useState<WebAudioPreviewSnapshot>(EMPTY_AUDIO_SNAPSHOT);
  const [sliceMapping] = useState(() => new SliceMapping());
  const [renderGraph] = useState(() => new RenderGraph());
  const [reaction, setReaction] = useState<SliceReactionView | null>(null);
  const [exportPending, setExportPending] = useState(false);
  const [exportProgress, setExportProgress] = useState<ReviewExportProgress | null>(null);
  const [exportManifest, setExportManifest] = useState<ExportManifestV1 | null>(null);
  const [exportError, setExportError] = useState<string | undefined>();

  useEffect(() => () => void audioPreview.dispose(), [audioPreview]);
  useEffect(() => {
    if (audioSnapshot.state !== "playing") return;
    let frame = 0;
    const refresh = () => {
      const next = audioPreview.snapshot();
      setAudioSnapshot(next);
      if (next.state === "playing") frame = requestAnimationFrame(refresh);
    };
    frame = requestAnimationFrame(refresh);
    return () => cancelAnimationFrame(frame);
  }, [audioPreview, audioSnapshot.state]);

  if (shouldSimulateError) {
    throw new Error("Simulated local shell failure");
  }

  async function select(kind: "svg" | "wav") {
    setPendingKind(kind);
    setRecoveryIssue(null);
    let phase: "selection" | "import" = "selection";
    try {
      const next = await selectOneLocalFile(kind, selections);
      phase = "import";
      if (kind === "svg" && next !== selections && next.svg) {
        const document = await loadSafeSvgDocument(next.svg);
        setSvgDocument(document);
      }
      if (kind === "wav" && next !== selections && next.wav) {
        const nextReaction = await analyzeTrustedWavReaction(next.wav, sliceMapping, renderGraph);
        const nextAudioSnapshot = await audioPreview.prepare(next.wav);
        setReaction(nextReaction);
        setAudioSnapshot(nextAudioSnapshot);
      }
      setSelections(next);
    } catch (error) {
      setRecoveryIssue(createRecoveryIssue(classifyImportIssue(kind, phase, error)));
    } finally {
      setPendingKind(null);
    }
  }

  async function playAudio() {
    setRecoveryIssue(null);
    try {
      setAudioSnapshot(await audioPreview.play());
    } catch {
      setRecoveryIssue(createRecoveryIssue("PLAYBACK_START_FAILED"));
    }
  }

  async function chooseExportTarget(): Promise<boolean> {
    setExportError(undefined);
    try {
      const next = await selectOneLocalFile("export_target", selections);
      setSelections(next);
      return next !== selections;
    } catch (error) {
      setExportError(errorCode(error) ?? "target_selection_failed");
      return false;
    }
  }

  async function exportReview(options: ReviewExportOptions) {
    if (!selections.wav || !selections.exportTarget || !reaction) {
      setExportError("missing_wav_or_target");
      return;
    }
    setExportPending(true);
    setExportError(undefined);
    setExportManifest(null);
    setExportProgress(null);
    try {
      const manifest = await createReviewExport(
        {
          optionVersion: 1,
          container: options.container,
          width: options.width,
          height: options.height,
          fpsNumerator: options.fps,
          fpsDenominator: 1,
          wavHandle: selections.wav.handle,
          exportTargetHandle: selections.exportTarget.handle,
        },
        {
          renderGraph,
          features: reaction.features,
          onProgress: setExportProgress,
        },
      );
      setExportManifest(manifest);
    } catch (error) {
      setExportError(errorCode(error) ?? "review_export_failed");
    } finally {
      setExportPending(false);
    }
  }

  function pauseAudio() {
    setAudioSnapshot(audioPreview.pause());
  }

  function stopAudio() {
    setAudioSnapshot(audioPreview.stop());
  }

  function seekAudio(positionSeconds: number) {
    setRecoveryIssue(null);
    try {
      setAudioSnapshot(audioPreview.seek(positionSeconds));
    } catch {
      setRecoveryIssue(createRecoveryIssue("PLAYBACK_SEEK_FAILED"));
    }
  }

  return (
    <div
      class={`app-shell${
        audioSnapshot.state === "playing" && reaction
          ? ` app-shell--reacting app-shell--reaction-${reaction.dominantBand}`
          : ""
      }`}
      data-playback-state={audioSnapshot.state}
    >
      <header class="app-header">
        <div>
          <p class="eyebrow">Audio-reactive visual engine</p>
          <h1>Spectraform</h1>
        </div>
        <AppStatus state="ready" message="Offline shell ready" />
      </header>

      <ImportPanel
        selections={selections}
        pendingKind={pendingKind}
        issue={recoveryIssue}
        onSelect={select}
      />

      <PlaybackBar
        snapshot={audioSnapshot}
        reaction={reaction}
        onPlay={playAudio}
        onPause={pauseAudio}
        onStop={stopAudio}
        onSeek={seekAudio}
      />

      <ExportPanel
        targetName={selections.exportTarget?.name ?? null}
        ready={Boolean(selections.wav && reaction)}
        pending={exportPending}
        progress={exportProgress}
        manifest={exportManifest}
        errorCode={exportError}
        onChooseTarget={chooseExportTarget}
        onExport={exportReview}
      />

      <Stage svgDocument={svgDocument} />
      <DebugSlot />
    </div>
  );
}

function classifyImportIssue(
  kind: "svg" | "wav",
  phase: "selection" | "import",
  error: unknown,
): RecoveryIssueCode {
  if (phase === "selection")
    return kind === "svg" ? "SVG_SELECTION_FAILED" : "WAV_SELECTION_FAILED";
  if (kind === "svg") {
    const svgCode = errorCode(error);
    const isSvgSafetyError =
      error instanceof SvgSafetyError || errorName(error) === "SvgSafetyError";
    if (
      isSvgSafetyError &&
      svgCode !== null &&
      ["chunk_rejected", "chunk_contract_violation", "digest_mismatch"].includes(svgCode)
    ) {
      return "SVG_IMPORT_READ_FAILED";
    }
    return isSvgSafetyError ? "SVG_IMPORT_REJECTED" : "SVG_SELECTION_FAILED";
  }
  return error instanceof WebAudioPreviewError || errorName(error) === "WebAudioPreviewError"
    ? "WAV_IMPORT_REJECTED"
    : "WAV_DECODE_FAILED";
}

function errorName(error: unknown): string | null {
  return typeof error === "object" && error !== null && "name" in error ? String(error.name) : null;
}

function errorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : null;
}

async function analyzeTrustedWavReaction(
  selection: LocalSelection,
  mapping: SliceMapping,
  renderGraph: RenderGraph,
): Promise<SliceReactionView> {
  const { samples, sampleRateHz } = await readPcm16Frame(selection);
  const features = new FeatureExtractor({ sampleRateHz }).extract(samples);
  mapping.reset();
  const mapped = mapping.update(features);
  const controls = createAudioControlSnapshotV1("slice-ui-analysis", 0, features);
  const rendered = renderGraph.evaluate(
    {
      seed: 5,
      timeSeconds: 0,
      config: { width: REACTION_RENDER_SIZE, height: REACTION_RENDER_SIZE, colorSpace: "srgb" },
    },
    controls,
  );
  const frameColor = averageFrameColor(rendered.frame.pixels?.data ?? []);
  const dominantBand = dominantFeatureBand(features);
  return Object.freeze({
    features,
    mapping: freezeMapping(mapped),
    dominantBand,
    frameColor,
    frameSignature: `${dominantBand}:${frameColor.join("-")}:${mapped.overallMask.toFixed(6)}`,
  });
}

async function readPcm16Frame(
  selection: LocalSelection,
): Promise<{ readonly samples: readonly number[]; readonly sampleRateHz: number }> {
  const receipt = selection.digestReceipt;
  if (selection.kind !== "wav" || !receipt || receipt.kind !== "wav") {
    throw new WebAudioPreviewError("invalid_selection_receipt");
  }
  const bytes = new Uint8Array(selection.size);
  for (let offset = 0; offset < selection.size;) {
    const length = Math.min(MAX_LOCAL_ASSET_CHUNK_BYTES, selection.size - offset);
    const chunk = await readLocalAssetChunk(selection, receipt.sha256, offset, length);
    if (!chunk.ok) throw new WebAudioPreviewError(chunk.error);
    if (
      chunk.offset !== offset ||
      chunk.totalSize !== selection.size ||
      chunk.bytes.byteLength !== length
    ) {
      throw new WebAudioPreviewError("invalid_chunk_sequence");
    }
    bytes.set(chunk.bytes, offset);
    offset += chunk.bytes.byteLength;
  }
  if ((await sha256Hex(bytes)) !== receipt.sha256) {
    throw new WebAudioPreviewError("assembled_digest_mismatch");
  }
  return decodePcm16Frame(bytes);
}

function decodePcm16Frame(bytes: Uint8Array): {
  readonly samples: readonly number[];
  readonly sampleRateHz: number;
} {
  if (bytes.byteLength < 44 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") {
    throw new WebAudioPreviewError("unsupported_pcm_wav");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0;
  let sampleRateHz = 0;
  let bitsPerSample = 0;
  let audioFormat = 0;
  let dataOffset = -1;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const id = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + length > bytes.byteLength) throw new WebAudioPreviewError("unsupported_pcm_wav");
    if (id === "fmt " && length >= 16) {
      audioFormat = view.getUint16(payload, true);
      channels = view.getUint16(payload + 2, true);
      sampleRateHz = view.getUint32(payload + 4, true);
      bitsPerSample = view.getUint16(payload + 14, true);
    } else if (id === "data") {
      dataOffset = payload;
      dataLength = length;
    }
    offset = payload + length + (length % 2);
  }
  if (
    audioFormat !== 1 ||
    channels < 1 ||
    bitsPerSample !== 16 ||
    sampleRateHz < 32_000 ||
    dataOffset < 0
  ) {
    throw new WebAudioPreviewError("unsupported_pcm_wav");
  }
  const availableFrames = Math.floor(dataLength / (channels * 2));
  const frameCount = Math.min(FEATURE_FRAME_SAMPLES, availableFrames);
  if (frameCount < 32) throw new WebAudioPreviewError("unsupported_pcm_wav");
  const samples = new Array<number>(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let mixed = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      mixed += view.getInt16(dataOffset + (frame * channels + channel) * 2, true) / 0x7fff;
    }
    samples[frame] = Math.max(-1, Math.min(1, mixed / channels));
  }
  return Object.freeze({ samples: Object.freeze(samples), sampleRateHz });
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function dominantFeatureBand(features: AudioFeaturesV1): "low" | "mid" | "high" {
  if (features.low >= features.mid && features.low >= features.high) return "low";
  return features.mid >= features.high ? "mid" : "high";
}

function freezeMapping(mapping: SliceMappingStateV1): SliceMappingStateV1 {
  return Object.freeze({
    overallMask: mapping.overallMask,
    roles: Object.freeze({ ...mapping.roles }),
  });
}

function averageFrameColor(pixels: readonly number[]): readonly [number, number, number] {
  if (pixels.length < 4) return Object.freeze([0, 0, 0]) as readonly [number, number, number];
  let red = 0;
  let green = 0;
  let blue = 0;
  const count = pixels.length / 4;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    red += pixels[offset] ?? 0;
    green += pixels[offset + 1] ?? 0;
    blue += pixels[offset + 2] ?? 0;
  }
  return Object.freeze([
    Math.round(red / count),
    Math.round(green / count),
    Math.round(blue / count),
  ]) as readonly [number, number, number];
}

export function App() {
  return (
    <AppErrorBoundary>
      <RuntimeShell />
    </AppErrorBoundary>
  );
}
