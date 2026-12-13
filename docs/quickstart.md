# Spectraform quickstart

Spectraform runs fully offline. It reads the SVG and WAV that you choose, keeps the originals unchanged, and writes only the review video to the destination you choose. The current local development app is ad-hoc signed for Apple Silicon and lives at `~/Applications/Spectraform-<version>-<commit>/Spectraform.app`.

1. In Finder, open `~/Applications`, open the newest `Spectraform-<version>-<commit>` folder, and double-click `Spectraform.app`.
2. Select **Choose SVG**, then choose the passive local SVG artwork you want to preview.
3. Check that the selected file name and SVG preview appear; an unsafe SVG is rejected without replacing the last valid preview.
4. Select **Choose WAV**, then choose a valid local PCM WAV file.
5. Press **Play** to hear the WAV and see its audio reaction; use **Pause**, **Stop**, or **Seek** as needed.
6. Under **Export video with audio**, choose the container, resolution, and frame rate.
7. Select **Choose target** and choose a new local `.mp4`, `.webm`, or `.mov` destination that does not already exist.
8. Select **Export 10-second review** and wait for **Export complete**; local FFmpeg 9.0.2 or newer must be available for this step.
9. For recovery, follow the correction shown beside an error, then choose the affected SVG, WAV, or export target again; existing valid selections remain intact.
10. For privacy, quit Spectraform normally when finished; it uploads nothing, has no runtime network access, and does not copy your source media into the repository.

If the app does not open, rebuild the durable local bundle from the repository with `pnpm package:macos:dev`, then repeat step 1 with the newly reported path. The build and its verification remain headless and never open an app window.
