import type { AudioFeaturesV1 } from "../../audio/FeatureExtractor.ts";
import type { WebAudioPreviewSnapshot } from "../../audio/WebAudioPreviewAdapter.ts";
import type { SliceMappingStateV1 } from "../../mapping/SliceMapping.ts";

export interface SliceReactionView {
  readonly features: AudioFeaturesV1;
  readonly mapping: SliceMappingStateV1;
  readonly dominantBand: "low" | "mid" | "high";
  readonly frameColor: readonly [number, number, number];
  readonly frameSignature: string;
}

interface PlaybackBarProps {
  readonly snapshot: WebAudioPreviewSnapshot;
  readonly reaction: SliceReactionView | null;
  readonly onPlay: () => Promise<void>;
  readonly onPause: () => void;
  readonly onStop: () => void;
  readonly onSeek: (positionSeconds: number) => void;
}

export function PlaybackBar({
  snapshot,
  reaction,
  onPlay,
  onPause,
  onStop,
  onSeek,
}: PlaybackBarProps) {
  const isReacting = snapshot.state === "playing" && reaction !== null;
  const reactionLevel = isReacting ? reaction.mapping.overallMask : 0;
  const frameColor = reaction?.frameColor ?? ([142, 113, 255] as const);

  return (
    <section class="playback-bar" aria-labelledby="playback-title" data-testid="audio-controls">
      <div>
        <p class="eyebrow">Local preview</p>
        <h2 id="playback-title">Playback</h2>
        <p data-testid="audio-position">
          {snapshot.positionSeconds.toFixed(3)} / {snapshot.durationSeconds.toFixed(3)} seconds
        </p>
      </div>
      <div class="playback-bar__controls">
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
      <label class="playback-bar__seek">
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
      <output
        class="playback-bar__reaction"
        data-testid="visible-reaction"
        data-active={isReacting ? "true" : "false"}
        data-dominant-band={reaction?.dominantBand ?? "none"}
        data-frame-signature={reaction?.frameSignature ?? "none"}
        data-low={reaction?.features.low.toFixed(6) ?? "0.000000"}
        data-mid={reaction?.features.mid.toFixed(6) ?? "0.000000"}
        data-high={reaction?.features.high.toFixed(6) ?? "0.000000"}
        aria-label={isReacting ? "Audio reaction active" : "Audio reaction idle"}
      >
        <span
          style={{
            transform: `scaleX(${reactionLevel.toFixed(6)})`,
            background: `rgb(${frameColor.join(" ")})`,
          }}
        />
      </output>
    </section>
  );
}
