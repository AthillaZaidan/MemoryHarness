import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error -- scripts/build-binary.mjs is plain ESM JS without a declaration file
import { defaultBinaryOutfile, parseBinaryBuildArgs } from "../scripts/build-binary.mjs";
import { loadPricingTable } from "../src/core/telemetry.js";

const REPOSITORY = path.resolve(import.meta.dir, "..");
const BUILD_SCRIPT = path.join(REPOSITORY, "scripts", "build.mjs");

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "mh-build-binary-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("build-binary script options", () => {
  test("uses POSIX mh and Windows mh.exe defaults", () => {
    const outDir = path.join(tempDir, "bin");
    expect(defaultBinaryOutfile({ platform: "linux", outDir })).toBe(path.join(outDir, "mh"));
    expect(defaultBinaryOutfile({ platform: "darwin", outDir })).toBe(path.join(outDir, "mh"));
    expect(defaultBinaryOutfile({ platform: "win32", outDir })).toBe(path.join(outDir, "mh.exe"));
    expect(defaultBinaryOutfile({ platform: "darwin", target: "bun-windows-x64", outDir })).toBe(
      path.join(outDir, "mh.exe"),
    );
    expect(defaultBinaryOutfile({ platform: "win32", target: "bun-linux-x64", outDir })).toBe(
      path.join(outDir, "mh"),
    );
  });

  test("parses --outfile, --target, --minify, and --no-minify", () => {
    const outDir = path.join(tempDir, "bin");
    expect(parseBinaryBuildArgs([], { platform: "linux", outDir })).toEqual({
      outfile: path.join(outDir, "mh"),
      target: undefined,
      minify: true,
    });

    const customOut = path.join(tempDir, "custom", "my-mh");
    expect(
      parseBinaryBuildArgs(["--outfile", customOut, "--target", "bun-linux-x64", "--no-minify"], {
        platform: "darwin",
        outDir,
      }),
    ).toEqual({
      outfile: path.resolve(customOut),
      target: "bun-linux-x64",
      minify: false,
    });

    expect(
      parseBinaryBuildArgs(["--target", "bun-windows-x64", "--minify"], {
        platform: "darwin",
        outDir,
      }),
    ).toEqual({
      outfile: path.join(outDir, "mh.exe"),
      target: "bun-windows-x64",
      minify: true,
    });
  });

  test("rejects invalid or conflicting options", () => {
    expect(() => parseBinaryBuildArgs(["--outfile", "   "])).toThrow("--outfile");
    expect(() => parseBinaryBuildArgs(["--target", ""])).toThrow("--target");
    expect(() => parseBinaryBuildArgs(["--minify", "--no-minify"])).toThrow("only one");
    expect(() => parseBinaryBuildArgs(["--unknown"])).toThrow();
  });
});

describe("bundled pricing table", () => {
  test("loadPricingTable returns valid models from static import", () => {
    const table = loadPricingTable();
    expect(table.currency).toBe("USD");
    expect(table.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(table.models).length).toBeGreaterThan(0);
    expect(table.models["claude-sonnet-5-6"]?.provider).toBe("anthropic");
    expect(table.models["gemini-4"]?.provider).toBe("gemini");
    expect(table.models["gpt-5-6"]?.provider).toBe("openai");
  });
});

describe("dist build compatibility", () => {
  test("node scripts/build.mjs succeeds and dist CLI prints version", () => {
    const outDir = path.join(tempDir, "dist");
    const build = spawnSync(process.execPath, [BUILD_SCRIPT, "--out-dir", outDir], {
      cwd: REPOSITORY,
      encoding: "utf8",
    });
    expect({ status: build.status, stderr: build.stderr }).toEqual({ status: 0, stderr: "" });
    const entry = path.join(outDir, "cli", "index.js");
    expect(existsSync(entry)).toBe(true);

    const version = spawnSync("node", [entry, "--version"], {
      cwd: tempDir,
      encoding: "utf8",
    });
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  }, 60_000);
});
