#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SHEBANG = "#!/usr/bin/env node";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutDir = path.join(root, "dist");

function prepareOutDir(outDir) {
  if (outDir === defaultOutDir) rmSync(outDir, { recursive: true, force: true });
  else if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`${outDir} is not empty`);
  }
}

function compile(outDir) {
  const configDir = mkdtempSync(path.join(tmpdir(), "mh-build-"));
  const configPath = path.join(configDir, "tsconfig.json");
  const config = {
    extends: path.join(root, "tsconfig.json"),
    compilerOptions: {
      noEmit: false,
      declaration: true,
      rootDir: path.join(root, "src"),
      outDir,
      types: ["node"],
      typeRoots: [path.join(root, "node_modules", "@types")],
    },
    include: [path.join(root, "src", "**", "*.ts")],
  };
  try {
    writeFileSync(configPath, JSON.stringify(config));
    const compiler = path.join(root, "node_modules", "typescript", "bin", "tsc");
    const { status, error } = spawnSync(process.execPath, [compiler, "-p", configPath], {
      cwd: root,
      stdio: "inherit",
    });
    if (error) throw error;
    if (status !== 0) throw new Error("tsc reported errors");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

function copyPricing(outDir) {
  const target = path.join(outDir, "core", "pricing.json");
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(path.join(root, "src", "core", "pricing.json"), target);
}

function finishEntry(outDir) {
  const entry = path.join(outDir, "cli", "index.js");
  const content = readFileSync(entry, "utf8");
  if (!content.startsWith("#!")) writeFileSync(entry, `${SHEBANG}\n${content}`);
  chmodSync(entry, 0o755);
  return entry;
}

try {
  const { values } = parseArgs({ options: { "out-dir": { type: "string" } } });
  const outDir = path.resolve(values["out-dir"] ?? defaultOutDir);
  prepareOutDir(outDir);
  compile(outDir);
  copyPricing(outDir);
  console.log(`Built ${path.relative(process.cwd(), finishEntry(outDir))}`);
} catch (error) {
  console.error(`build: ${error.message}`);
  process.exitCode = 1;
}
