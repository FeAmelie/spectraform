import { useEffect, useRef } from "preact/hooks";

import type { SafeSvgDocumentV1 } from "../../import/SvgSafety.ts";
import { ScreenOutput } from "../../visual/output/ScreenOutput.ts";
import { createFoundationFrame } from "../../visual/synthetic/createFoundationFrame.ts";

interface StageProps {
  readonly svgDocument: SafeSvgDocumentV1 | null;
}

export function Stage({ svgDocument }: StageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const output = new ScreenOutput(canvas);
    const { frame } = createFoundationFrame();
    void output.present(frame);
    return () => {
      void output.close();
    };
  }, []);

  return (
    <main class="stage" aria-labelledby="stage-title" data-testid="stage">
      <div class="stage-copy">
        <p class="eyebrow">Local composition</p>
        <h2 id="stage-title">Visual stage</h2>
        <p>
          {svgDocument
            ? "Passive SVG preview ready. Add an audio source to continue."
            : "Import an SVG and an audio source to begin a local session."}
        </p>
      </div>
      <div
        class="stage-surface"
        role="img"
        aria-label="Deterministic generated Spectraform foundation frame"
      >
        <canvas
          ref={canvasRef}
          width={96}
          height={96}
          aria-hidden="true"
          style={{ width: "min(80%, 24rem)", aspectRatio: "1", imageRendering: "pixelated" }}
        />
        {svgDocument ? (
          <div
            data-testid="svg-preview"
            aria-label="Passive local SVG preview"
            style={{
              display: "grid",
              placeItems: "center",
              width: "min(80%, 24rem)",
              aspectRatio: `${svgDocument.intrinsic.width} / ${svgDocument.intrinsic.height}`,
            }}
            dangerouslySetInnerHTML={{ __html: svgDocument.sourceText }}
          />
        ) : null}
      </div>
    </main>
  );
}
