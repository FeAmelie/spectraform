import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";

const webUrl = process.env.SPECTRAFORM_WEB_URL ?? "http://127.0.0.1:4173";

test.beforeEach(async ({ page }) => {
  await page.route("**/*", async (route) => {
    const hostname = new URL(route.request().url()).hostname;
    if (["127.0.0.1", "localhost"].includes(hostname)) await route.continue();
    else await route.abort("blockedbyclient");
  });
});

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

test("renders one passive local SVG and preserves it across named attacks, cancel, and bridge failure", async ({
  page,
}) => {
  const passive = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    '  <rect width="64" height="64" fill="#7049ff"/>',
    '  <circle cx="32" cy="32" r="12" fill="#f3f0ff"/>',
    "</svg>",
  ].join("\n");
  const attackSources = [
    '<svg viewBox="0 0 1 1"><script>1</script></svg>',
    '<svg viewBox="0 0 1 1" onload="alert(1)"><path/></svg>',
    '<svg viewBox="0 0 1 1"><image href=https://example.invalid/x /></svg>',
    '<svg viewBox="0 0 1 1"><image href="data:image/svg+xml,x"/></svg>',
    '<svg viewBox="0 0 1 1"><foreignObject/></svg>',
    '<svg viewBox="0 0 1 1"><style>path{fill:red}</style></svg>',
    '<svg viewBox="0 0 1 1"><path style="fill:red"/></svg>',
    '<svg viewBox="0 0 1 1"><path fill="url(https://x)"/></svg>',
    '<!DOCTYPE svg><svg viewBox="0 0 1 1"></svg>',
    '<!ENTITY x "y"><svg viewBox="0 0 1 1"></svg>',
    '<svg viewBox="0 0 1 1"><animate attributeName="x"/></svg>',
    '<svg viewBox="0 0 1 1"><iframe/></svg>',
  ];
  const cssEscapeSources = [
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\72l(https://example.invalid/a#p)"/></svg>`,
    String.raw`<svg viewBox="0 0 1 1"><path stroke="\75rl(https://example.invalid/b#p)"/></svg>`,
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\000072l(https://example.invalid/c#p)"/></svg>`,
    String.raw`<svg viewBox="0 0 1 1"><path fill="\75\72\6c(https://example.invalid/d#p)"/></svg>`,
    '<svg viewBox="0 0 1 1"><path fill="u/**/rl(https://example.invalid/e#p)"/></svg>',
    '<svg viewBox="0 0 1 1"><path fill="u&#x72;l(https://example.invalid/f#p)"/></svg>',
    String.raw`<svg viewBox="0 0 1 1"><path filter="u\72l(https://example.invalid/g#p)"/></svg>`,
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\72 l(https://example.invalid/h#p)"/></svg>`,
  ];
  const generatedAttackSources = [...attackSources, ...cssEscapeSources];
  const cancelIndex = generatedAttackSources.length + 1;
  const bridgeErrorIndex = cancelIndex + 1;
  const fixtures = [passive, ...generatedAttackSources, null, passive].map((source, index) => ({
    source,
    handle: `local-svg-${String(index).padStart(16, "0")}`,
    name: index === 0 ? "generated-safe.svg" : `generated-case-${index}.svg`,
    digest:
      source === null
        ? null
        : createHash("sha256").update(new TextEncoder().encode(source)).digest("hex"),
    mode:
      index === cancelIndex ? "cancel" : index === bridgeErrorIndex ? "bridge-error" : "selected",
  }));

  await page.addInitScript((generatedFixtures) => {
    const requests: unknown[] = [];
    const sources = new Map(
      generatedFixtures
        .filter((fixture) => fixture.source !== null)
        .map((fixture) => [fixture.handle, new TextEncoder().encode(fixture.source!)]),
    );
    let svgIndex = 0;
    Object.assign(globalThis, {
      __LOCAL_SELECTION_REQUESTS__: requests,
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
            const fixture = generatedFixtures[svgIndex++];
            if (!fixture || fixture.mode === "cancel") {
              return { schemaVersion: 1, outcome: "cancelled", selection: null };
            }
            const bytes = sources.get(fixture.handle)!;
            return {
              schemaVersion: 1,
              outcome: "selected",
              selection: {
                schemaVersion: 1,
                handle: fixture.handle,
                kind: "svg",
                name: fixture.name,
                size: bytes.byteLength,
                status: "ready",
                digestReceipt: {
                  schemaVersion: 1,
                  handle: fixture.handle,
                  kind: "svg",
                  sha256: fixture.digest,
                },
              },
            };
          }
          if (command === "register_local_selection" && request.kind === "wav") {
            const handle = "local-wav-0000000000000001";
            return {
              schemaVersion: 1,
              outcome: "selected",
              selection: {
                schemaVersion: 1,
                handle,
                kind: "wav",
                name: "generated.wav",
                size: 32,
                status: "ready",
                digestReceipt: {
                  schemaVersion: 1,
                  handle,
                  kind: "wav",
                  sha256: "b".repeat(64),
                },
              },
            };
          }
          if (command === "read_local_asset_chunk_command") {
            const fixture = generatedFixtures.find(
              (candidate) => candidate.handle === request.handle,
            );
            if (fixture?.mode === "bridge-error") throw new Error("synthetic bridge failure");
            const bytes = sources.get(request.handle ?? "");
            if (!bytes) throw new Error("unknown synthetic handle");
            const offset = request.offset ?? 0;
            const length = request.length ?? 0;
            return {
              schemaVersion: 1,
              handle: request.handle,
              kind: "svg",
              sha256: request.sha256,
              offset,
              totalSize: bytes.byteLength,
              bytes: [...bytes.subarray(offset, offset + length)],
              error: null,
            };
          }
          throw new Error(`unexpected command: ${command}`);
        },
      },
    });
  }, fixtures);

  const remoteRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) remoteRequests.push(request.url());
  });
  await page.goto(webUrl);
  await page.evaluate(() => {
    Object.assign(globalThis, { __OBJECT_URL_CALLS__: 0, __FETCH_CALLS_AFTER_LOAD__: 0 });
    URL.createObjectURL = () => {
      (globalThis as typeof globalThis & { __OBJECT_URL_CALLS__: number }).__OBJECT_URL_CALLS__ +=
        1;
      throw new Error("object URLs are forbidden for local preview");
    };
    globalThis.fetch = () => {
      (
        globalThis as typeof globalThis & { __FETCH_CALLS_AFTER_LOAD__: number }
      ).__FETCH_CALLS_AFTER_LOAD__ += 1;
      return Promise.reject(new Error("fetch is forbidden for local preview"));
    };
  });

  const chooseSvg = page.getByRole("button", { name: "Choose SVG" });
  await chooseSvg.click();
  await expect(page.getByTestId("svg-selection")).toContainText("generated-safe.svg");
  await expect(page.getByTestId("svg-preview")).toBeVisible();
  await expect(page.getByTestId("svg-preview").locator("svg")).toBeVisible();
  const validPreview = await page.getByTestId("svg-preview").innerHTML();

  for (let index = 0; index < generatedAttackSources.length; index += 1) {
    await chooseSvg.click();
    await expect(page.getByTestId("selection-message")).toContainText("SVG rejected:");
    await expect(page.getByTestId("svg-selection")).toContainText("generated-safe.svg");
    await expect(page.getByTestId("svg-preview")).toHaveJSProperty("innerHTML", validPreview);
  }

  await chooseSvg.click();
  await expect(page.getByTestId("svg-preview")).toHaveJSProperty("innerHTML", validPreview);
  await chooseSvg.click();
  await expect(page.getByTestId("selection-message")).toContainText("Could not select SVG");
  await expect(page.getByTestId("svg-preview")).toHaveJSProperty("innerHTML", validPreview);

  await page.getByRole("button", { name: "Choose WAV" }).click();
  await expect(page.getByTestId("wav-selection")).toContainText("generated.wav");
  await expect(page.getByTestId("svg-preview")).toHaveJSProperty("innerHTML", validPreview);

  const evidence = await page.evaluate(() => ({
    requests: (globalThis as typeof globalThis & { __LOCAL_SELECTION_REQUESTS__: unknown[] })
      .__LOCAL_SELECTION_REQUESTS__,
    objectUrls: (globalThis as typeof globalThis & { __OBJECT_URL_CALLS__: number })
      .__OBJECT_URL_CALLS__,
    fetches: (globalThis as typeof globalThis & { __FETCH_CALLS_AFTER_LOAD__: number })
      .__FETCH_CALLS_AFTER_LOAD__,
  }));
  expect(evidence.objectUrls).toBe(0);
  expect(evidence.fetches).toBe(0);
  expect(JSON.stringify(evidence.requests)).not.toContain("path");
  expect(JSON.stringify(evidence.requests)).not.toContain("File");
  expect(remoteRequests).toEqual([]);
});

test("renders a safe application error state", async ({ page }) => {
  await page.goto(`${webUrl}/?simulate-error=1`);
  await expect(page.getByTestId("app-error")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("safe error state");
});
