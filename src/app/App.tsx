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
  type LocalSelectionContext,
  type LocalSelectionKind,
} from "../platform/tauri/projectCommand";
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
import { PlaybackBar } from "../ui/status/PlaybackBar.tsx";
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
  const [recoveryIssue, setRecoveryIssue] = useState<RecoveryIssue | null>(null);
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
        setAudioSnapshot(await audioPreview.prepare(next.wav));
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
      class={`app-shell${audioSnapshot.state === "playing" ? " app-shell--reacting" : ""}`}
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
        onPlay={playAudio}
        onPause={pauseAudio}
        onStop={stopAudio}
        onSeek={seekAudio}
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

export function App() {
  return (
    <AppErrorBoundary>
      <RuntimeShell />
    </AppErrorBoundary>
  );
}
