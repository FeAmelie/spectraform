import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const packageVersion = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
).version;
const commitId = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const app =
  process.env.SPECTRAFORM_MACOS_DEV_APP ??
  join(
    homedir(),
    "Applications",
    `Spectraform-${packageVersion}-${commitId.slice(0, 8)}`,
    "Spectraform.app",
  );

test("the durable local app contains the complete offline slice and launches headlessly", () => {
  assert.ok(app, "SPECTRAFORM_MACOS_DEV_APP must identify the packaged app");
  assert.equal(existsSync(app), true);

  const resources = join(app, "Contents/Resources");
  const web = join(resources, "foundation-web");
  const index = readFileSync(join(web, "index.html"), "utf8");
  const scripts = readdirSync(join(web, "assets"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(join(web, "assets", name), "utf8"))
    .join("\n");
  assert.match(index, /<script[^>]+assets\//);
  assert.doesNotMatch(index, /https?:|localhost|127\.0\.0\.1/);
  for (const userFlow of [
    "Choose artwork and audio",
    "SVG artwork",
    "WAV audio",
    "Playback",
    "Export video with audio",
    "Export 10-second review",
  ]) {
    assert.ok(scripts.includes(userFlow), `packaged slice is missing: ${userFlow}`);
  }

  const buildInfo = JSON.parse(readFileSync(join(resources, "build-info.json"), "utf8")) as {
    version: string;
    commit_id: string;
  };
  const executable = join(app, "Contents/MacOS/Spectraform");
  const smoke = execFileSync(executable, [], {
    encoding: "utf8",
    env: { ...process.env, SPECTRAFORM_HEADLESS_SMOKE: "1" },
    timeout: 30_000,
  });
  assert.match(smoke, /spectraform-headless-smoke/);
  assert.match(smoke, new RegExp(`version=${buildInfo.version}`));
  assert.match(smoke, new RegExp(`commit=${buildInfo.commit_id}`));
  assert.match(smoke, /architecture=arm64 signature=adhoc/);
});

test("the app bundle requests no protected macOS data capability", () => {
  assert.ok(app, "SPECTRAFORM_MACOS_DEV_APP must identify the packaged app");
  const plist = readFileSync(join(app, "Contents/Info.plist"), "utf8");
  assert.doesNotMatch(
    plist,
    /NS(?:AppleEvents|Calendars|Camera|Contacts|DesktopFolder|DocumentsFolder|Microphone|PhotoLibrary)UsageDescription/,
  );
  assert.doesNotMatch(plist, /com\.apple\.security\.automation\.apple-events/);
});

test("the quickstart stays executable and compact", () => {
  const quickstart = readFileSync(join(root, "docs/quickstart.md"), "utf8");
  const steps = quickstart.match(/^\d+\. /gm) ?? [];
  assert.ok(steps.length > 0 && steps.length <= 12);
  for (const required of ["Choose SVG", "Choose WAV", "Play", "Export", "privacy", "recovery"]) {
    assert.match(quickstart.toLowerCase(), new RegExp(required.toLowerCase()));
  }
  assert.match(
    readFileSync(join(root, "README.md"), "utf8"),
    /\[Quickstart\]\(docs\/quickstart\.md\)/,
  );
});
