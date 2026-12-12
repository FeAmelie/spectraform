import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

import { createSyntheticAudio } from "../fixtures/generators/audio.ts";

const webUrl = process.env.SPECTRAFORM_WEB_URL ?? "http://127.0.0.1:4173";
const generatedWav = createSyntheticAudio(0x6006, 48_000 * 2).wav;

test.beforeEach(async ({ page }) => {
  await page.route("**/*", async (route) => {
    const hostname = new URL(route.request().url()).hostname;
    if (["127.0.0.1", "localhost"].includes(hostname)) await route.continue();
    else await route.abort("blockedbyclient");
  });
});

test("the production-built mounted UI performs the opaque review-export broker sequence", async ({
  page,
}) => {
  expect(new URL(webUrl).port).not.toBe("1420");
  await installBrokerHarness(page);
  await page.goto(webUrl);

  await page.getByRole("button", { name: "Choose WAV" }).click();
  await expect(page.getByTestId("wav-selection")).toContainText("generated.wav");
  await page.getByLabel("Container").selectOption("webm");
  await page.getByLabel("Resolution").selectOption("320x180");
  await page.getByLabel("Frames per second").selectOption("24");
  await page.getByRole("button", { name: "Choose target" }).click();
  await expect(page.getByTestId("export-target")).toContainText("review.webm");
  await page.getByRole("button", { name: "Export 10-second review" }).click();
  await expect(page.getByTestId("export-complete")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId("export-manifest")).toContainText("320×180 · 24 FPS · WEBM");

  const calls = await page.evaluate(
    () => (globalThis as typeof globalThis & { __EXPORT_CALLS__: unknown[] }).__EXPORT_CALLS__,
  );
  expect(calls).toHaveLength(242);
  expect(calls[0]).toEqual({
    command: "begin_review_export_v1",
    request: {
      schemaVersion: 1,
      wavHandle: "wav-handle-000001",
      exportTargetHandle: "target-handle-001",
      rendererRevision: "spectraform-renderer-v1",
      container: "webm",
      width: 320,
      height: 180,
      fpsNumerator: 24,
      fpsDenominator: 1,
      frameCount: 240,
    },
  });
  expect(calls[1]).toEqual({
    command: "write_review_frame_v1",
    request: { schemaVersion: 1, jobHandle: "job-opaque-001", frameIndex: 0, rgbaLength: 230_400 },
  });
  expect(calls[240]).toEqual({
    command: "write_review_frame_v1",
    request: {
      schemaVersion: 1,
      jobHandle: "job-opaque-001",
      frameIndex: 239,
      rgbaLength: 230_400,
    },
  });
  expect(calls[241]).toEqual({
    command: "finalize_review_export_v1",
    request: { schemaVersion: 1, jobHandle: "job-opaque-001" },
  });
  expect(JSON.stringify(calls)).not.toMatch(/path|File|fetch|blob:|arguments|executable/u);
});

test("an ordered-frame rejection cancels the opaque session and shows a stable error", async ({
  page,
}) => {
  await installBrokerHarness(page, true);
  await page.goto(webUrl);
  await page.getByRole("button", { name: "Choose WAV" }).click();
  await page.getByLabel("Container").selectOption("webm");
  await page.getByLabel("Frames per second").selectOption("24");
  await page.getByRole("button", { name: "Choose target" }).click();
  await page.getByRole("button", { name: "Export 10-second review" }).click();
  await expect(page.getByTestId("export-error")).toHaveText("invalid_response");
  const commands = await page.evaluate(() =>
    (
      globalThis as typeof globalThis & { __EXPORT_CALLS__: Array<{ command: string }> }
    ).__EXPORT_CALLS__.map(({ command }) => command),
  );
  expect(commands).toEqual([
    "begin_review_export_v1",
    "write_review_frame_v1",
    "cancel_review_export_v1",
  ]);
});

test("a path-bearing manifest is rejected and never displayed", async ({ page }) => {
  await installBrokerHarness(page, false, true);
  await page.goto(webUrl);
  await page.getByRole("button", { name: "Choose WAV" }).click();
  await page.getByLabel("Container").selectOption("webm");
  await page.getByLabel("Frames per second").selectOption("24");
  await page.getByRole("button", { name: "Choose target" }).click();
  await page.getByRole("button", { name: "Export 10-second review" }).click();
  await expect(page.getByTestId("export-error")).toHaveText("invalid_response");
  await expect(page.getByTestId("export-manifest")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("/private/tmp/unsafe.webm");
});

async function installBrokerHarness(
  page: Page,
  rejectFirstFrame = false,
  injectUnsafeManifest = false,
): Promise<void> {
  const bytes = [...generatedWav];
  const digest = createHash("sha256").update(generatedWav).digest("hex");
  await page.addInitScript(
    ({ wavBytes, wavDigest, reject, unsafeManifest }) => {
      const calls: unknown[] = [];
      class SyntheticAudioContext {
        state = "running";
        destination = {};
        async decodeAudioData() {
          return { duration: 2, sampleRate: 48_000 };
        }
        createBufferSource() {
          return {
            buffer: null,
            onended: null,
            connect() {},
            disconnect() {},
            start() {},
            stop() {},
          };
        }
        async resume() {}
        async close() {}
      }
      Object.assign(globalThis, {
        AudioContext: SyntheticAudioContext,
        __EXPORT_CALLS__: calls,
        __TAURI_INTERNALS__: {
          invoke: async (command: string, args: { request: Record<string, unknown> }) => {
            const request = args.request;
            if (command === "register_local_selection" && request.kind === "wav") {
              return {
                schemaVersion: 1,
                outcome: "selected",
                selection: {
                  schemaVersion: 1,
                  handle: "wav-handle-000001",
                  kind: "wav",
                  name: "generated.wav",
                  size: wavBytes.length,
                  status: "ready",
                  digestReceipt: {
                    schemaVersion: 1,
                    handle: "wav-handle-000001",
                    kind: "wav",
                    sha256: wavDigest,
                  },
                },
              };
            }
            if (command === "register_local_selection" && request.kind === "export_target") {
              return {
                schemaVersion: 1,
                outcome: "selected",
                selection: {
                  schemaVersion: 1,
                  handle: "target-handle-001",
                  kind: "export_target",
                  name: "review.webm",
                  size: 0,
                  status: "ready",
                },
              };
            }
            if (command === "read_local_asset_chunk_command") {
              const offset = Number(request.offset);
              const length = Number(request.length);
              return {
                schemaVersion: 1,
                handle: request.handle,
                kind: "wav",
                sha256: request.sha256,
                offset,
                totalSize: wavBytes.length,
                bytes: wavBytes.slice(offset, offset + length),
                error: null,
              };
            }
            if (command === "begin_review_export_v1") {
              calls.push({ command, request });
              return { schemaVersion: 1, jobHandle: "job-opaque-001", expectedFrameCount: 240 };
            }
            if (command === "write_review_frame_v1") {
              const frameIndex = Number(request.frameIndex);
              calls.push({
                command,
                request: {
                  ...request,
                  rgba: undefined,
                  rgbaLength: (request.rgba as number[]).length,
                },
              });
              if (reject && frameIndex === 0)
                return { schemaVersion: 1, acceptedFrameIndex: 1, nextFrameIndex: 2 };
              return {
                schemaVersion: 1,
                acceptedFrameIndex: frameIndex,
                nextFrameIndex: frameIndex + 1,
              };
            }
            if (command === "cancel_review_export_v1") {
              calls.push({ command, request });
              return { schemaVersion: 1, cancelled: true };
            }
            if (command === "finalize_review_export_v1") {
              calls.push({ command, request });
              return {
                schemaVersion: 1,
                rendererRevision: "spectraform-renderer-v1",
                container: "webm",
                width: 320,
                height: 180,
                fpsNumerator: 24,
                fpsDenominator: 1,
                frameCount: 240,
                verification: {
                  videoStreams: 1,
                  audioStreams: 1,
                  decodeExitCode: 0,
                  durationErrorSeconds: 0,
                  avStartOffsetSeconds: 0,
                  avEndOffsetSeconds: 0,
                  frameToleranceSeconds: 1 / 24,
                },
                ...(unsafeManifest ? { outputPath: "/private/tmp/unsafe.webm" } : {}),
              };
            }
            throw new Error(`unexpected command: ${command}`);
          },
        },
      });
    },
    {
      wavBytes: bytes,
      wavDigest: digest,
      reject: rejectFirstFrame,
      unsafeManifest: injectUnsafeManifest,
    },
  );
}
