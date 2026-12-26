#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultEntry = path.join(root, "src", "cli", "index.ts");
const defaultOutDir = path.join(root, "dist", "bin");

export function defaultBinaryOutfile({
  platform = process.platform,
  target,
  outDir = defaultOutDir,
} = {}) {
  const isWindows = target ? target.toLowerCase().includes("windows") : platform === "win32";
  return path.join(outDir, isWindows ? "mh.exe" : "mh");
}

export function parseBinaryBuildArgs(
  argv,
  { platform = process.platform, outDir = defaultOutDir } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      outfile: { type: "string" },
      target: { type: "string" },
      minify: { type: "boolean" },
      "no-minify": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.outfile !== undefined && !values.outfile.trim()) {
    throw new Error("--outfile needs a non-empty path");
  }
  if (values.target !== undefined && !values.target.trim()) {
    throw new Error("--target needs a non-empty Bun target");
  }
  if (values.minify && values["no-minify"]) {
    throw new Error("Use only one of --minify and --no-minify");
  }

  const target = values.target?.trim();
  const outfile = path.resolve(
    values.outfile?.trim() ?? defaultBinaryOutfile({ platform, target, outDir }),
  );
  const minify = values["no-minify"] ? false : true;

  return { outfile, target, minify };
}

export function resolveBunBinary({
  env = process.env,
  platform = process.platform,
  versions = process.versions,
  execPath = process.execPath,
} = {}) {
  if (versions.bun) return execPath;

  const pathValue = env.PATH ?? env.Path ?? "";
  const candidates =
    platform === "win32" ? ["bun.exe", "bun.cmd", "bun.bat", "bun"] : ["bun"];

  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }

  throw new Error("Could not find the bun binary on PATH. Install Bun 1.4 or later.");
}

export function buildBinary(
  argv = process.argv.slice(2),
  { entry = defaultEntry, platform = process.platform, outDir = defaultOutDir } = {},
) {
  const { outfile, target, minify } = parseBinaryBuildArgs(argv, { platform, outDir });
  const bun = resolveBunBinary({ platform });
  const isWindowsTarget = target ? target.toLowerCase().includes("windows") : platform === "win32";

  mkdirSync(path.dirname(outfile), { recursive: true });

  const args = ["build", entry, "--compile", "--outfile", outfile];
  if (minify) args.push("--minify");
  if (target) args.push("--target", target);

  const { status, error } = spawnSync(bun, args, {
    cwd: root,
    stdio: "inherit",
  });
  if (error) throw error;
  if (status !== 0) {
    throw new Error(`bun build --compile exited with status ${status ?? "unknown"}`);
  }

  if (platform !== "win32" && !isWindowsTarget) {
    chmodSync(outfile, 0o755);
  }

  const isDarwinTarget = target ? target.toLowerCase().includes("darwin") : platform === "darwin";
  if (platform === "darwin" && isDarwinTarget) {
    // Bun appends the bundle onto the Mach-O binary, which invalidates the ad-hoc
    // signature on Apple Silicon (exit 137 / SIGKILL) unless re-signed.
    const sign = spawnSync("codesign", ["--force", "--sign", "-", outfile], {
      stdio: "inherit",
    });
    if (sign.error) throw sign.error;
    if (sign.status !== 0) {
      throw new Error(`codesign exited with status ${sign.status ?? "unknown"}`);
    }
  }

  const sizeMb = (statSync(outfile).size / (1024 * 1024)).toFixed(1);
  return { outfile, target, minify, sizeMb };
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const { outfile, sizeMb } = buildBinary(process.argv.slice(2));
    const displayPath = path.relative(process.cwd(), outfile) || outfile;
    console.log(`Built ${displayPath} (${sizeMb} MB)`);
  } catch (error) {
    console.error(`build-binary: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
