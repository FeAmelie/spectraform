import { useState } from "preact/hooks";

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

function RuntimeShell() {
  const shouldSimulateError = new URLSearchParams(window.location.search).has("simulate-error");
  const [selections, setSelections] = useState<LocalSelectionContext>(Object.freeze({}));
  const [pendingKind, setPendingKind] = useState<LocalSelectionKind | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [svgDocument, setSvgDocument] = useState<SafeSvgDocumentV1 | null>(null);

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
      setSelections(next);
    } catch (error) {
      setSelectionError(
        error instanceof SvgSafetyError
          ? `SVG rejected: ${error.code}`
          : `Could not select ${kind.toUpperCase()}. Try again.`,
      );
    } finally {
      setPendingKind(null);
    }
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
      </section>

      <Stage svgDocument={svgDocument} />
      <DebugSlot />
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
