import { useEffect, useState } from "preact/hooks";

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
import {
  selectOneLocalFile,
  type LocalSelection,
  type LocalSelectionContext,
  type LocalSelectionKind,
} from "../platform/tauri/projectCommand";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { DebugSlot } from "../ui/debug/DebugSlot";
import { Stage } from "../ui/stage/Stage";
import { AppStatus } from "../ui/status/AppStatus";
import { RuntimeContextStore } from "./runtime/RuntimeContextStore.ts";

const EMPTY_AUDIO_SNAPSHOT: WebAudioPreviewSnapshot = Object.freeze({
  state: "stopped",
  positionSeconds: 0,
  durationSeconds: 0,
  ready: false,
});

function RuntimeShell() {
  const shouldSimulateError = new URLSearchParams(window.location.search).has("simulate-error");
  const [selections, setSelections] = useState<LocalSelectionContext>(Object.freeze({}));
  const [pendingKind, setPendingKind] = useState<LocalSelectionKind | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [svgDocument, setSvgDocument] = useState<SafeSvgDocumentV1 | null>(null);
  const [runtimeStore] = useState(() => new RuntimeContextStore());
  const [audioPreview] = useState(() => new WebAudioPreviewAdapter(runtimeStore.playbackClock));
  const [audioSnapshot, setAudioSnapshot] = useState<WebAudioPreviewSnapshot>(EMPTY_AUDIO_SNAPSHOT);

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
    setSelectionError(null);
    try {
      const next = await selectOneLocalFile(kind, selections);
      if (kind === "svg" && next !== selections && next.svg) {
        const document = await loadSafeSvgDocument(next.svg);
        setSvgDocument(document);
      }
      if (kind === "wav" && next !== selections && next.wav) {
        setAudioSnapshot(await audioPreview.prepare(next.wav));
      }
      setSelections(next);
    } catch (error) {
      setSelectionError(
        error instanceof SvgSafetyError
          ? `SVG rejected: ${error.code}`
          : error instanceof WebAudioPreviewError
            ? `WAV rejected: ${error.code}`
            : `Could not select ${kind.toUpperCase()}. Try again.`,
      );
    } finally {
      setPendingKind(null);
    }
  }

  async function playAudio() {
    setSelectionError(null);
    try {
      setAudioSnapshot(await audioPreview.play());
    } catch (error) {
      setSelectionError(
        error instanceof WebAudioPreviewError ? error.message : "Could not play WAV. Try again.",
      );
    }
  }

  function pauseAudio() {
    setAudioSnapshot(audioPreview.pause());
  }

  function stopAudio() {
    setAudioSnapshot(audioPreview.stop());
  }

  function seekAudio(positionSeconds: number) {
    setAudioSnapshot(audioPreview.seek(positionSeconds));
  }

  return (
    <div class="app-shell">
      <header class="app-header">
        <div>
          <p class="eyebrow">Audio-reactive visual engine</p>
          <h1>Spectraform</h1>
        </div>
        <AppStatus state="ready" message="Offline shell ready" />
      </header>

      <section class="source-selection" aria-labelledby="source-selection-title">
        <div class="source-selection__intro">
          <p class="eyebrow">Local sources</p>
          <h2 id="source-selection-title">Choose artwork and audio</h2>
          <p>Files stay on this device. Spectraform retains only a temporary opaque handle.</p>
        </div>
        <div class="source-selection__controls">
          <SelectionControl
            label="SVG artwork"
            kind="svg"
            selection={selections.svg}
            pending={pendingKind === "svg"}
            disabled={pendingKind !== null}
            onSelect={select}
          />
          <SelectionControl
            label="WAV audio"
            kind="wav"
            selection={selections.wav}
            pending={pendingKind === "wav"}
            disabled={pendingKind !== null}
            onSelect={select}
          />
        </div>
        <p
          class="source-selection__message"
          role="status"
          aria-live="polite"
          data-testid="selection-message"
        >
          {selectionError ?? (pendingKind ? "Opening secure native file dialog…" : "Ready")}
        </p>
        <AudioControls
          snapshot={audioSnapshot}
          onPlay={playAudio}
          onPause={pauseAudio}
          onStop={stopAudio}
          onSeek={seekAudio}
        />
      </section>

      <Stage svgDocument={svgDocument} />
      <DebugSlot />
    </div>
  );
}

interface AudioControlsProps {
  readonly snapshot: WebAudioPreviewSnapshot;
  readonly onPlay: () => Promise<void>;
  readonly onPause: () => void;
  readonly onStop: () => void;
  readonly onSeek: (positionSeconds: number) => void;
}

function AudioControls({ snapshot, onPlay, onPause, onStop, onSeek }: AudioControlsProps) {
  return (
    <div class="audio-controls" data-testid="audio-controls">
      <p data-testid="audio-position">
        {snapshot.positionSeconds.toFixed(3)} / {snapshot.durationSeconds.toFixed(3)} seconds
      </p>
      <div>
        <button type="button" disabled={!snapshot.ready} onClick={() => void onPlay()}>
          Play
        </button>
        <button
          type="button"
          disabled={!snapshot.ready || snapshot.state !== "playing"}
          onClick={onPause}
        >
          Pause
        </button>
        <button type="button" disabled={!snapshot.ready} onClick={onStop}>
          Stop
        </button>
      </div>
      <label>
        Seek
        <input
          aria-label="Seek"
          type="range"
          min="0"
          max={String(snapshot.durationSeconds)}
          step="0.001"
          value={String(snapshot.positionSeconds)}
          disabled={!snapshot.ready}
          onInput={(event) => onSeek(Number(event.currentTarget.value))}
        />
      </label>
    </div>
  );
}

interface SelectionControlProps {
  readonly label: string;
  readonly kind: "svg" | "wav";
  readonly selection?: LocalSelection;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onSelect: (kind: "svg" | "wav") => Promise<void>;
}

function SelectionControl({
  label,
  kind,
  selection,
  pending,
  disabled,
  onSelect,
}: SelectionControlProps) {
  return (
    <article class="source-card" data-testid={`${kind}-selection`}>
      <div>
        <h3>{label}</h3>
        <p class="source-card__status">{selection?.status ?? "not selected"}</p>
      </div>
      <dl>
        <div>
          <dt>Name</dt>
          <dd>{selection?.name ?? "—"}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{selection ? `${selection.size} bytes` : "—"}</dd>
        </div>
      </dl>
      <button type="button" disabled={disabled} onClick={() => void onSelect(kind)}>
        {pending ? "Selecting…" : `Choose ${kind.toUpperCase()}`}
      </button>
    </article>
  );
}

export function App() {
  return (
    <AppErrorBoundary>
      <RuntimeShell />
    </AppErrorBoundary>
  );
}
