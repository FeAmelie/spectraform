import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

import { RECOVERY_GUIDANCE, type RecoveryIssueCode } from "../../src/ui/import/ImportPanel.tsx";
import { createSyntheticAudio } from "../fixtures/generators/audio.ts";

const webUrl = process.env.SPECTRAFORM_WEB_URL ?? "http://127.0.0.1:4173";
const safeSvg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
  '  <rect width="64" height="64" fill="#7049ff"/>',
  '  <circle cx="32" cy="32" r="12" fill="#f3f0ff"/>',
  "</svg>",
].join("\n");
const rejectedSvg = '<svg viewBox="0 0 64 64"><script>1</script></svg>';
const generatedWav = createSyntheticAudio(0x5005, 48_000 * 2);

test.beforeEach(async ({ page }) => {
  await page.route("**/*", async (route) => {
    const hostname = new URL(route.request().url()).hostname;
    if (["127.0.0.1", "localhost"].includes(hostname)) await route.continue();
    else await route.abort("blockedbyclient");
  });
});

test("keyboard and mouse complete the built local slice and show a visible reaction", async ({
  page,
}) => {
  expect(new URL(webUrl).port).not.toBe("1420");
  await installHarness(page, "happy");
  await page.goto(webUrl);

  const chooseSvg = page.getByRole("button", { name: "Choose SVG" });
  await chooseSvg.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("svg-preview")).toBeVisible();
  await expect(page.getByTestId("svg-selection")).toContainText("generated-safe.svg");

  await page.getByRole("button", { name: "Choose WAV" }).click();
  await expect(page.getByTestId("wav-selection")).toContainText("generated-48khz.wav");
  await page.getByRole("button", { name: "Play" }).click();
  await expect(page.getByTestId("visible-reaction")).toHaveAttribute("data-active", "true");
  await expect
    .poll(async () =>
      Number((await page.getByTestId("audio-position").textContent())?.split(" ")[0]),
    )
    .toBeGreaterThan(0.05);

  const evidence = await page.evaluate(() => ({
    events: (globalThis as typeof globalThis & { __SLICE_EVENTS__: string[] }).__SLICE_EVENTS__,
    requests: (globalThis as typeof globalThis & { __SLICE_REQUESTS__: unknown[] })
      .__SLICE_REQUESTS__,
  }));
  expect(evidence.events.slice(0, 4)).toEqual(["decode", "source", "connect", "start:0.000"]);
  expect(JSON.stringify(evidence.requests)).not.toMatch(/path|File|fetch/u);
});

test("generated low and high signals produce distinct reactive RenderGraph output", async ({
  browser,
}) => {
  const results: Array<{ band: string | null; signature: string | null; background: string }> = [];
  for (const frequencyHz of [93.75, 12_000]) {
    const context = await browser.newContext();
    const signalPage = await context.newPage();
    await signalPage.route("**/*", async (route) => {
      const hostname = new URL(route.request().url()).hostname;
      if (["127.0.0.1", "localhost"].includes(hostname)) await route.continue();
      else await route.abort("blockedbyclient");
    });
    await installHarness(signalPage, "happy", frequencyHz);
    await signalPage.goto(webUrl);
    await signalPage.getByRole("button", { name: "Choose WAV" }).click();
    await signalPage.getByRole("button", { name: "Play" }).click();
    const reaction = signalPage.getByTestId("visible-reaction");
    await expect(reaction).toHaveAttribute("data-active", "true");
    results.push({
      band: await reaction.getAttribute("data-dominant-band"),
      signature: await reaction.getAttribute("data-frame-signature"),
      background: await reaction
        .locator("span")
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    });
    await context.close();
  }

  expect(results[0]?.band).toBe("low");
  expect(results[1]?.band).toBe("high");
  expect(results[0]?.signature).not.toBe(results[1]?.signature);
  expect(results[0]?.background).not.toBe(results[1]?.background);
});

const ERROR_CASES = Object.freeze([
  ["svg-selection", "SVG_SELECTION_FAILED", "svg"],
  ["svg-rejected", "SVG_IMPORT_REJECTED", "svg"],
  ["svg-read", "SVG_IMPORT_READ_FAILED", "svg"],
  ["wav-selection", "WAV_SELECTION_FAILED", "wav"],
  ["wav-rejected", "WAV_IMPORT_REJECTED", "wav"],
  ["wav-decode", "WAV_DECODE_FAILED", "wav"],
  ["play-start", "PLAYBACK_START_FAILED", "play"],
  ["play-seek", "PLAYBACK_SEEK_FAILED", "seek"],
] as const satisfies readonly (readonly [string, RecoveryIssueCode, string])[]);

test("all eight stable errors show exactly one correction and keep the last valid context", async ({
  page,
}) => {
  expect(Object.keys(RECOVERY_GUIDANCE)).toHaveLength(8);
  await installHarness(page, "dynamic");

  for (const [scenario, code, action] of ERROR_CASES) {
    await page.goto(`${webUrl}/?error-case=${scenario}`);

    if (action === "svg") {
      const choose = page.getByRole("button", { name: "Choose SVG" });
      await choose.click();
      await expect(page.getByTestId("svg-selection")).toContainText("generated-safe.svg");
      const previousPreview = await page.getByTestId("svg-preview").innerHTML();
      await choose.click();
      await assertRecovery(page, code);
      await expect(page.getByTestId("svg-selection")).toContainText("generated-safe.svg");
      await expect(page.getByTestId("svg-preview")).toHaveJSProperty("innerHTML", previousPreview);
      continue;
    }

    const choose = page.getByRole("button", { name: "Choose WAV" });
    await choose.click();
    await expect(page.getByTestId("wav-selection")).toContainText("generated-48khz.wav");

    if (action === "wav") {
      await choose.click();
    } else if (action === "play") {
      await page.getByRole("button", { name: "Play" }).click();
    } else {
      await page.getByRole("button", { name: "Play" }).click();
      await expect
        .poll(async () =>
          Number((await page.getByTestId("audio-position").textContent())?.split(" ")[0]),
        )
        .toBeGreaterThan(0.03);
      const beforeFailedSeek = Number(
        (await page.getByTestId("audio-position").textContent())?.split(" ")[0],
      );
      await page.getByRole("slider", { name: "Seek" }).fill("0.500");
      await assertRecovery(page, code);
      await expect(page.getByTestId("visible-reaction")).toHaveAttribute("data-active", "true");
      await expect(page.getByRole("button", { name: "Pause" })).toBeEnabled();
      await expect
        .poll(async () =>
          Number((await page.getByTestId("audio-position").textContent())?.split(" ")[0]),
        )
        .toBeGreaterThan(beforeFailedSeek);
      const events = await page.evaluate(
        () => (globalThis as typeof globalThis & { __SLICE_EVENTS__: string[] }).__SLICE_EVENTS__,
      );
      expect(events.filter((event) => event === "source")).toHaveLength(2);
      expect(events.filter((event) => event.startsWith("start:"))).toHaveLength(2);
    }

    if (action !== "seek") await assertRecovery(page, code);
    await expect(page.getByTestId("wav-selection")).toContainText("generated-48khz.wav");
    await expect(page.getByRole("button", { name: "Play" })).toBeEnabled();
  }
});

async function assertRecovery(page: Page, code: RecoveryIssueCode): Promise<void> {
  await expect(page.getByTestId("recovery-code")).toHaveText(code);
  await expect(page.getByTestId("recovery-correction")).toHaveText(RECOVERY_GUIDANCE[code]);
  await expect(page.getByTestId("recovery-correction")).toHaveCount(1);
}

async function installHarness(
  page: Page,
  scenario: string,
  signalFrequencyHz?: number,
): Promise<void> {
  const svgSources = [safeSvg, rejectedSvg];
  const svgDigests = svgSources.map((source) =>
    createHash("sha256").update(new TextEncoder().encode(source)).digest("hex"),
  );
  const wav = signalFrequencyHz ? createToneWav(signalFrequencyHz) : generatedWav.wav;
  const wavBytes = [...wav];
  const wavDigest = createHash("sha256").update(wav).digest("hex");

  await page.addInitScript(
    ({ activeScenario, sources, digests, bytes, digest }) => {
      const currentScenario =
        activeScenario === "dynamic"
          ? (new URLSearchParams(location.search).get("error-case") ?? "happy")
          : activeScenario;
      const events: string[] = [];
      const requests: unknown[] = [];
      let svgSelections = 0;
      let wavSelections = 0;
      let decodeCalls = 0;
      let sourceCalls = 0;

      class SyntheticAudioContext {
        state = currentScenario === "play-start" ? "suspended" : "running";
        destination = {};
        async decodeAudioData() {
          decodeCalls += 1;
          events.push("decode");
          if (currentScenario === "wav-decode" && decodeCalls === 2) {
            throw new Error("synthetic decode rejection");
          }
          return { duration: 2, sampleRate: 48_000 };
        }
        createBufferSource() {
          sourceCalls += 1;
          if (currentScenario === "play-seek" && sourceCalls === 2) {
            throw new Error("synthetic seek source rejection");
          }
          events.push("source");
          return {
            buffer: null,
            onended: null,
            connect: () => events.push("connect"),
            disconnect: () => events.push("disconnect"),
            start: (_when: number, offset: number) => events.push(`start:${offset.toFixed(3)}`),
            stop: () => events.push("stop"),
          };
        }
        async resume() {
          if (currentScenario === "play-start") throw new Error("synthetic resume rejection");
        }
        async close() {}
      }

      Object.assign(globalThis, {
        AudioContext: SyntheticAudioContext,
        __SLICE_EVENTS__: events,
        __SLICE_REQUESTS__: requests,
        __TAURI_INTERNALS__: {
          invoke: async (command: string, args: unknown) => {
            requests.push({ command, args });
            const request = (
              args as {
                request: {
                  kind?: "svg" | "wav";
                  handle?: string;
                  sha256?: string;
                  offset?: number;
                  length?: number;
                };
              }
            ).request;

            if (command === "register_local_selection" && request.kind === "svg") {
              const index = svgSelections++;
              if (currentScenario === "svg-selection" && index === 1) {
                throw new Error("synthetic SVG selection rejection");
              }
              const handle = `local-svg-${String(index).padStart(16, "0")}`;
              const source =
                index === 1 && currentScenario === "svg-rejected" ? sources[1]! : sources[0]!;
              const encoded = new TextEncoder().encode(source);
              return {
                schemaVersion: 1,
                outcome: "selected",
                selection: {
                  schemaVersion: 1,
                  handle,
                  kind: "svg",
                  name: index === 0 ? "generated-safe.svg" : "generated-next.svg",
                  size: encoded.length,
                  status: "ready",
                  digestReceipt: {
                    schemaVersion: 1,
                    handle,
                    kind: "svg",
                    sha256:
                      index === 1 && currentScenario === "svg-rejected" ? digests[1] : digests[0],
                  },
                },
              };
            }

            if (command === "register_local_selection" && request.kind === "wav") {
              const index = wavSelections++;
              if (currentScenario === "wav-selection" && index === 1) {
                throw new Error("synthetic WAV selection rejection");
              }
              const handle = `local-wav-${String(index).padStart(16, "0")}`;
              return {
                schemaVersion: 1,
                outcome: "selected",
                selection: {
                  schemaVersion: 1,
                  handle,
                  kind: "wav",
                  name: index === 0 ? "generated-48khz.wav" : "generated-next.wav",
                  size: bytes.length,
                  status: "ready",
                  digestReceipt: { schemaVersion: 1, handle, kind: "wav", sha256: digest },
                },
              };
            }

            if (command === "read_local_asset_chunk_command") {
              const offset = request.offset ?? 0;
              const length = request.length ?? 0;
              if (request.handle?.startsWith("local-svg")) {
                const index = Number(request.handle.slice(-1));
                if (currentScenario === "svg-read" && index === 1) {
                  return {
                    schemaVersion: 1,
                    handle: request.handle,
                    kind: "svg",
                    sha256: request.sha256,
                    offset,
                    totalSize: null,
                    bytes: [],
                    error: "invalid_handle",
                  };
                }
                const source =
                  index === 1 && currentScenario === "svg-rejected" ? sources[1]! : sources[0]!;
                const svgBytes = new TextEncoder().encode(source);
                return {
                  schemaVersion: 1,
                  handle: request.handle,
                  kind: "svg",
                  sha256: request.sha256,
                  offset,
                  totalSize: svgBytes.length,
                  bytes: [...svgBytes.slice(offset, offset + length)],
                  error: null,
                };
              }
              const wavIndex = Number(request.handle?.slice(-1) ?? "0");
              return {
                schemaVersion: 1,
                handle: request.handle,
                kind: "wav",
                sha256: request.sha256,
                offset,
                totalSize:
                  currentScenario === "wav-rejected" && wavIndex === 1
                    ? bytes.length + 1
                    : bytes.length,
                bytes: bytes.slice(offset, offset + length),
                error: null,
              };
            }
            throw new Error(`unexpected command: ${command}`);
          },
        },
      });
    },
    {
      activeScenario: scenario,
      sources: svgSources,
      digests: svgDigests,
      bytes: wavBytes,
      digest: wavDigest,
    },
  );
}

function createToneWav(frequencyHz: number, sampleRateHz = 48_000): Uint8Array {
  const sampleCount = 4096;
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const writeAscii = (offset: number, value: string): void => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, sampleCount * 2, true);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.sin((2 * Math.PI * frequencyHz * index) / sampleRateHz) * 0.8;
    view.setInt16(44 + index * 2, Math.round(sample * 0x7fff), true);
  }
  return bytes;
}
