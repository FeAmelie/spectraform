import { useState } from "preact/hooks";

import {
  REVIEW_EXPORT_CONTAINERS,
  REVIEW_EXPORT_RESOLUTIONS,
  type ReviewExportContainer,
  type ExportManifestV1,
} from "../../export/ReviewExport.ts";
import type { EncoderFramerate } from "../../export/EncoderJob.ts";

export interface ReviewExportOptions {
  readonly container: ReviewExportContainer;
  readonly width: number;
  readonly height: number;
  readonly fps: EncoderFramerate;
}

interface ExportPanelProps {
  readonly targetName: string | null;
  readonly ready: boolean;
  readonly pending: boolean;
  readonly progress: { readonly completedFrames: number; readonly totalFrames: number } | null;
  readonly manifest: ExportManifestV1 | null;
  readonly errorCode?: string;
  readonly onChooseTarget: (container: ReviewExportContainer) => Promise<boolean>;
  readonly onExport: (options: ReviewExportOptions) => Promise<void>;
}

export function ExportPanel({
  targetName,
  ready,
  pending,
  progress,
  manifest,
  errorCode,
  onChooseTarget,
  onExport,
}: ExportPanelProps) {
  const [container, setContainer] = useState<ReviewExportContainer>("mp4");
  const [resolution, setResolution] = useState("320x180");
  const [fps, setFps] = useState<EncoderFramerate>(30);
  const [submitted, setSubmitted] = useState(false);
  const [previousContainer, setPreviousContainer] = useState(container);
  const activeTarget = container === previousContainer ? targetName : null;
  const [width, height] = resolution.split("x").map(Number) as [number, number];

  async function chooseTarget() {
    setSubmitted(false);
    if (await onChooseTarget(container)) setPreviousContainer(container);
  }

  async function exportReview() {
    setSubmitted(false);
    await onExport({ container, width, height, fps });
    setSubmitted(true);
  }

  return (
    <section class="export-panel" aria-labelledby="export-panel-title">
      <div>
        <p class="eyebrow">Local review export</p>
        <h2 id="export-panel-title">Export video with audio</h2>
        <p>Ten seconds are rendered locally. Existing files are never overwritten.</p>
      </div>

      <div class="export-panel__options">
        <label>
          Container
          <select
            aria-label="Container"
            value={container}
            disabled={pending}
            onChange={(event) => setContainer(event.currentTarget.value as ReviewExportContainer)}
          >
            {REVIEW_EXPORT_CONTAINERS.map((value) => (
              <option value={value}>{value.toUpperCase()}</option>
            ))}
          </select>
        </label>

        <label>
          Resolution
          <select
            aria-label="Resolution"
            value={resolution}
            disabled={pending}
            onChange={(event) => setResolution(event.currentTarget.value)}
          >
            {REVIEW_EXPORT_RESOLUTIONS.map(
              ({ width: optionWidth, height: optionHeight, label }) => (
                <option value={`${optionWidth}x${optionHeight}`}>
                  {label} — {optionWidth}×{optionHeight}
                </option>
              ),
            )}
          </select>
        </label>

        <label>
          Frames per second
          <select
            aria-label="Frames per second"
            value={String(fps)}
            disabled={pending}
            onChange={(event) => setFps(Number(event.currentTarget.value) as EncoderFramerate)}
          >
            {[24, 25, 30, 50, 60].map((value) => (
              <option value={String(value)}>{value} FPS</option>
            ))}
          </select>
        </label>
      </div>

      <div class="export-panel__target" data-testid="export-target">
        <span>Target</span>
        <strong>{activeTarget ?? "not selected"}</strong>
        <button type="button" disabled={pending} onClick={() => void chooseTarget()}>
          Choose target
        </button>
      </div>

      <button
        type="button"
        disabled={pending || !ready || activeTarget === null}
        onClick={() => void exportReview()}
      >
        {pending ? "Exporting…" : "Export 10-second review"}
      </button>

      {progress ? (
        <div class="export-panel__progress">
          <progress value={progress.completedFrames} max={progress.totalFrames} />
          <span>
            {progress.completedFrames} / {progress.totalFrames} frames
          </span>
        </div>
      ) : null}

      <div role={errorCode ? "alert" : "status"} aria-live="polite">
        {errorCode ? <code data-testid="export-error">{errorCode}</code> : null}
        {submitted && manifest && !errorCode ? (
          <span data-testid="export-complete">Export complete</span>
        ) : null}
      </div>
      {manifest ? (
        <dl class="export-panel__manifest" data-testid="export-manifest">
          <div>
            <dt>Video</dt>
            <dd>
              {manifest.width}×{manifest.height} · {manifest.fpsNumerator} FPS ·{" "}
              {manifest.container.toUpperCase()}
            </dd>
          </div>
          <div>
            <dt>Frames</dt>
            <dd>{manifest.frameCount}</dd>
          </div>
          <div>
            <dt>Verification</dt>
            <dd>
              {manifest.verification.videoStreams} video / {manifest.verification.audioStreams}{" "}
              audio · decoded
            </dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}
