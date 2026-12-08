export const RECOVERY_GUIDANCE = Object.freeze({
  SVG_SELECTION_FAILED: "Choose the local SVG again.",
  SVG_IMPORT_REJECTED: "Choose a passive SVG without active or external content.",
  SVG_IMPORT_READ_FAILED: "Choose the SVG again to create a fresh local handle.",
  WAV_SELECTION_FAILED: "Choose the local WAV again.",
  WAV_IMPORT_REJECTED: "Choose an unchanged local WAV with a valid receipt.",
  WAV_DECODE_FAILED: "Choose a valid PCM WAV file.",
  PLAYBACK_START_FAILED: "Press Stop, then start playback again.",
  PLAYBACK_SEEK_FAILED: "Pause playback, then seek again.",
} as const);

export type RecoveryIssueCode = keyof typeof RECOVERY_GUIDANCE;

const RECOVERY_SUMMARY: Readonly<Record<RecoveryIssueCode, string>> = Object.freeze({
  SVG_SELECTION_FAILED: "Could not select SVG.",
  SVG_IMPORT_REJECTED: "SVG rejected:",
  SVG_IMPORT_READ_FAILED: "SVG rejected:",
  WAV_SELECTION_FAILED: "Could not select WAV.",
  WAV_IMPORT_REJECTED: "WAV rejected:",
  WAV_DECODE_FAILED: "WAV rejected:",
  PLAYBACK_START_FAILED: "Playback failed:",
  PLAYBACK_SEEK_FAILED: "Playback failed:",
});

export interface RecoveryIssue {
  readonly code: RecoveryIssueCode;
  readonly correction: string;
}

export function createRecoveryIssue(code: RecoveryIssueCode): RecoveryIssue {
  return Object.freeze({ code, correction: RECOVERY_GUIDANCE[code] });
}

interface ImportPanelProps {
  readonly selections: ImportSelectionContext;
  readonly pendingKind: ImportSelectionKind | null;
  readonly issue: RecoveryIssue | null;
  readonly onSelect: (kind: "svg" | "wav") => Promise<void>;
}

type ImportSelectionKind = "svg" | "wav";

interface ImportSelectionView {
  readonly name: string;
  readonly size: number;
  readonly status: string;
}

interface ImportSelectionContext {
  readonly svg?: ImportSelectionView;
  readonly wav?: ImportSelectionView;
}

export function ImportPanel({ selections, pendingKind, issue, onSelect }: ImportPanelProps) {
  return (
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
          onSelect={onSelect}
        />
        <SelectionControl
          label="WAV audio"
          kind="wav"
          selection={selections.wav}
          pending={pendingKind === "wav"}
          disabled={pendingKind !== null}
          onSelect={onSelect}
        />
      </div>
      <div
        class={`source-selection__message${issue ? " source-selection__message--error" : ""}`}
        role={issue ? "alert" : "status"}
        aria-live="polite"
        data-testid="selection-message"
      >
        {issue ? (
          <div class="recovery-notice" data-testid="recovery-notice">
            <span>{RECOVERY_SUMMARY[issue.code]}</span>
            <code data-testid="recovery-code">{issue.code}</code>
            <p data-testid="recovery-correction">{issue.correction}</p>
          </div>
        ) : (
          <p>{pendingKind ? "Opening secure native file dialog…" : "Ready"}</p>
        )}
      </div>
    </section>
  );
}

interface SelectionControlProps {
  readonly label: string;
  readonly kind: "svg" | "wav";
  readonly selection?: ImportSelectionView;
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
