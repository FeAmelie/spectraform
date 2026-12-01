import { expect, test } from "@playwright/test";

const webUrl = process.env.SPECTRAFORM_WEB_URL ?? "http://127.0.0.1:4173";

test("renders the offline application shell with semantic regions", async ({ page }) => {
  const remoteRequests: string[] = [];

  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
      remoteRequests.push(request.url());
    }
  });

  await page.goto(webUrl);

  await expect(page.getByTestId("stage")).toBeVisible();
  await expect(page.getByTestId("app-status")).toContainText("Offline shell ready");
  await expect(page.getByRole("button", { name: "Choose SVG" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose WAV" })).toBeVisible();
  await expect(page.getByTestId("debug-slot")).toBeVisible();
  expect(remoteRequests).toEqual([]);
});

test("keeps SVG and WAV selection contexts separate and preserves them on cancel", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const requests: unknown[] = [];
    let svgCalls = 0;
    Object.assign(globalThis, {
      __LOCAL_SELECTION_REQUESTS__: requests,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: unknown) => {
          requests.push({ command, args });
          const request = (args as { request: { kind: "svg" | "wav" } }).request;
          if (request.kind === "svg") {
            svgCalls += 1;
            if (svgCalls === 2) {
              return { schemaVersion: 1, outcome: "cancelled", selection: null };
            }
            return {
              schemaVersion: 1,
              outcome: "selected",
              selection: {
                schemaVersion: 1,
                handle: "local-svg-0000000000000001",
                kind: "svg",
                name: "mask.svg",
                size: 128,
                status: "ready",
              },
            };
          }
          return {
            schemaVersion: 1,
            outcome: "selected",
            selection: {
              schemaVersion: 1,
              handle: "local-wav-0000000000000001",
              kind: "wav",
              name: "sound.wav",
              size: 4096,
              status: "ready",
            },
          };
        },
      },
    });
  });

  await page.goto(webUrl);
  await page.getByRole("button", { name: "Choose SVG" }).click();
  await expect(page.getByTestId("svg-selection")).toContainText("mask.svg");
  await expect(page.getByTestId("svg-selection")).toContainText("128 bytes");
  await expect(page.getByTestId("svg-selection")).toContainText("ready");

  await page.getByRole("button", { name: "Choose SVG" }).click();
  await expect(page.getByTestId("svg-selection")).toContainText("mask.svg");

  await page.getByRole("button", { name: "Choose WAV" }).click();
  await expect(page.getByTestId("wav-selection")).toContainText("sound.wav");
  await expect(page.getByTestId("wav-selection")).toContainText("4096 bytes");
  await expect(page.getByTestId("wav-selection")).toContainText("ready");

  const requests = await page.evaluate(
    () =>
      (globalThis as typeof globalThis & { __LOCAL_SELECTION_REQUESTS__: unknown[] })
        .__LOCAL_SELECTION_REQUESTS__,
  );
  expect(requests).toEqual([
    {
      command: "register_local_selection",
      args: { request: { schemaVersion: 1, kind: "svg" } },
    },
    {
      command: "register_local_selection",
      args: { request: { schemaVersion: 1, kind: "svg" } },
    },
    {
      command: "register_local_selection",
      args: { request: { schemaVersion: 1, kind: "wav" } },
    },
  ]);
});

test("renders a safe application error state", async ({ page }) => {
  await page.goto(`${webUrl}/?simulate-error=1`);
  await expect(page.getByTestId("app-error")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("safe error state");
});
