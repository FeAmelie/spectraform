import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  beginReviewExport,
  cancelReviewExport,
  finalizeReviewExport,
  writeReviewFrame,
  type EncoderInvoker,
} from "../../src/platform/tauri/encoderCommand.ts";

test("the bridge exposes only opaque review-export authority", async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invoke: EncoderInvoker = async <Result>(
    command: string,
    args: Record<string, unknown>,
  ): Promise<Result> => {
    calls.push({ command, args });
    return {} as Result;
  };

  await beginReviewExport(
    {
      schemaVersion: 1,
      wavHandle: "local-wav-opaque",
      exportTargetHandle: "local-export-opaque",
      rendererRevision: "renderer-v1",
      container: "mp4",
      width: 1280,
      height: 720,
      fpsNumerator: 30,
      fpsDenominator: 1,
      frameCount: 300,
    },
    invoke,
  );
  await writeReviewFrame(
    { schemaVersion: 1, jobHandle: "review-export-opaque", frameIndex: 0, rgba: [0, 0, 0, 255] },
    invoke,
  );
  await finalizeReviewExport({ schemaVersion: 1, jobHandle: "review-export-opaque" }, invoke);
  await cancelReviewExport({ schemaVersion: 1, jobHandle: "review-export-opaque" }, invoke);

  assert.deepEqual(
    calls.map(({ command }) => command),
    [
      "begin_review_export_v1",
      "write_review_frame_v1",
      "finalize_review_export_v1",
      "cancel_review_export_v1",
    ],
  );
  const serialized = JSON.stringify(calls);
  assert.doesNotMatch(
    serialized,
    /(?:output|input|project|export|diagnostics)(?:Path|Root)|executable|arguments/i,
  );
});

test("the native broker is fail-closed, bounded, atomic, and path-private", async () => {
  const [broker, job, ffmpeg, capability, tauriConfig] = await Promise.all([
    readFile(new URL("../../src-tauri/src/commands/review_export.rs", import.meta.url), "utf8"),
    readFile(new URL("../../src-tauri/src/export/encoder_job.rs", import.meta.url), "utf8"),
    readFile(new URL("../../src-tauri/src/export/ffmpeg.rs", import.meta.url), "utf8"),
    readFile(new URL("../../src-tauri/capabilities/project.json", import.meta.url), "utf8"),
    readFile(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
  ]);

  assert.equal((broker.match(/#\[tauri::command\]/g) ?? []).length, 4);
  assert.equal((broker.match(/deny_unknown_fields/g) ?? []).length, 4);
  assert.match(broker, /LocalSelectionKind::Wav/);
  assert.match(broker, /LocalSelectionKind::ExportTarget/);
  assert.match(broker, /request\.frame_index != session\.next_frame_index/);
  assert.match(broker, /frame_byte_count/);
  assert.match(broker, /create_new\(true\)/);
  assert.match(broker, /DirBuilderExt/);
  assert.match(broker, /builder\.mode\(0o700\)\.create\(path\)/);
  assert.doesNotMatch(broker, /set_permissions/);
  assert.match(
    broker,
    /temporary_directory_identity\s*\.still_matches\(&session\.temporary_directory\)/,
  );
  assert.match(broker, /fs::hard_link/);
  assert.match(broker, /fs::remove_dir_all/);
  assert.doesNotMatch(broker, /pub struct .*Path|pub .*_path:/);
  assert.match(job, /"-n"\.into\(\)/);
  assert.doesNotMatch(job, /"-y"\.into\(\)/);
  assert.match(ffmpeg, /Command::new\(program\)/);
  assert.doesNotMatch(ffmpeg, /(?:^|\W)(?:sh|bash|zsh)(?:\W|$)|-c["']/mu);

  const permissions = (JSON.parse(capability) as { permissions: unknown[] }).permissions;
  assert.deepEqual(permissions, []);
  const csp = (JSON.parse(tauriConfig) as { app: { security: { csp: string } } }).app.security.csp;
  assert.match(csp, /connect-src 'none'/);
});
