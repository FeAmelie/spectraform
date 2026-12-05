import type { ProjectRuntimeContext } from "../project/ProjectSnapshot.ts";
import { PlaybackClock } from "../../audio/PlaybackClock.ts";

export class RuntimeContextStore {
  #active: ProjectRuntimeContext | undefined;
  #activationCount = 0;
  readonly playbackClock: PlaybackClock;

  constructor(playbackClock = new PlaybackClock()) {
    this.playbackClock = playbackClock;
  }

  get active(): ProjectRuntimeContext | undefined {
    return this.#active;
  }

  get activationCount(): number {
    return this.#activationCount;
  }

  activate(context: ProjectRuntimeContext): void {
    this.#active = context;
    this.#activationCount += 1;
  }
}
