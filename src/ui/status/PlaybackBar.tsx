import type { WebAudioPreviewSnapshot } from "../../audio/WebAudioPreviewAdapter.ts";

interface PlaybackBarProps {
  readonly snapshot: WebAudioPreviewSnapshot;
  readonly onPlay: () => Promise<void>;
  readonly onPause: () => void;
  readonly onStop: () => void;
  readonly onSeek: (positionSeconds: number) => void;
}

export function PlaybackBar({ snapshot, onPlay, onPause, onStop, onSeek }: PlaybackBarProps) {
  const reactionLevel =
    snapshot.state === "playing"
      ? Math.max(0.08, Math.abs(Math.sin(snapshot.positionSeconds * Math.PI * 3)))
      : 0;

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
        data-active={snapshot.state === "playing" ? "true" : "false"}
        aria-label={snapshot.state === "playing" ? "Audio reaction active" : "Audio reaction idle"}
      >
        <span style={{ transform: `scaleX(${reactionLevel.toFixed(3)})` }} />
      </output>
    </section>
  );
}
