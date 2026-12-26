import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AUTO_OUTLINE_MIN_LINES,
  AUTO_OUTLINE_MIN_SYMBOLS,
  detectOutlineLanguage,
  extractFileOutline,
  formatFileOutline,
  shouldAutoOutline,
  type FileSymbol,
} from "../src/core/file-outline.js";

function findSymbol(
  symbols: readonly FileSymbol[],
  name: string,
  parent?: string,
): FileSymbol | undefined {
  return symbols.find(
    (s) => s.name === name && (parent === undefined || s.parent === parent),
  );
}

describe("detectOutlineLanguage", () => {
  it("maps all supported source and markdown extensions", () => {
    expect(detectOutlineLanguage("a.ts")).toBe("ts");
    expect(detectOutlineLanguage("a.tsx")).toBe("ts");
    expect(detectOutlineLanguage("a.mts")).toBe("ts");
    expect(detectOutlineLanguage("a.cts")).toBe("ts");
    expect(detectOutlineLanguage("a.TS")).toBe("ts");

    expect(detectOutlineLanguage("a.js")).toBe("js");
    expect(detectOutlineLanguage("a.jsx")).toBe("js");
    expect(detectOutlineLanguage("a.mjs")).toBe("js");
    expect(detectOutlineLanguage("a.cjs")).toBe("js");

    expect(detectOutlineLanguage("dir/script.py")).toBe("python");
    expect(detectOutlineLanguage("cmd/main.go")).toBe("go");
    expect(detectOutlineLanguage("src/lib.rs")).toBe("rust");

    for (const ext of [".java", ".kt", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp"]) {
      expect(detectOutlineLanguage(`file${ext}`)).toBe("c_family");
    }

    expect(detectOutlineLanguage("README.md")).toBe("markdown");
  });

  it("returns undefined for non-code files so auto-outline never touches them", () => {
    for (const file of [
      "notes.txt",
      "server.log",
      "package.json",
      "data.csv",
      "config.yaml",
      "config.toml",
      "image.png",
      "Makefile",
    ]) {
      expect(detectOutlineLanguage(file)).toBeUndefined();
      expect(extractFileOutline(file, "export function nope() {}\n".repeat(400))).toBeUndefined();
    }
  });
});

describe("extractFileOutline — real MemoryHarness files", () => {
  const repoRoot = path.resolve(import.meta.dir, "..");

  it("indexes src/core/unfold.ts with exact startLine and endLine despite regex literal and inline return types", () => {
    const relPath = "src/core/unfold.ts";
    const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
    const lines = content.split("\n");
    if (lines.at(-1) === "") lines.pop();

    const outline = extractFileOutline(relPath, content);
    expect(outline).toBeDefined();
    expect(outline!.lang).toBe("ts");
    expect(outline!.totalLines).toBe(lines.length);
    expect(outline!.imports).toEqual([
      "./artifact-index.js",
      "./artifact-store.js",
      "./types.js",
    ]);

    const nestedQuantifier = findSymbol(outline!.symbols, "NESTED_QUANTIFIER");
    expect(nestedQuantifier?.exported).toBe(true);
    expect(lines[nestedQuantifier!.startLine - 1]).toContain("export const NESTED_QUANTIFIER");

    const sliceUtf16Safe = findSymbol(outline!.symbols, "sliceUtf16Safe");
    expect(sliceUtf16Safe).toBeDefined();
    expect(lines[sliceUtf16Safe!.startLine - 1]).toContain("export function sliceUtf16Safe(");
    expect(lines[sliceUtf16Safe!.endLine - 1]?.trim()).toBe("}");
    expect(sliceUtf16Safe!.endLine).toBeGreaterThan(sliceUtf16Safe!.startLine + 5);

    const viewLines = findSymbol(outline!.symbols, "ViewLines");
    expect(viewLines?.kind).toBe("class");
    expect(lines[viewLines!.endLine - 1]?.trim()).toBe("}");

    const atMethod = findSymbol(outline!.symbols, "at", "ViewLines");
    expect(atMethod?.kind).toBe("method");
    expect(atMethod!.startLine).toBeGreaterThan(viewLines!.startLine);
    expect(atMethod!.endLine).toBeLessThan(viewLines!.endLine);
    expect(lines[atMethod!.endLine - 1]?.trim()).toBe("}");

    const formatPatternSearch = findSymbol(outline!.symbols, "formatPatternSearch");
    expect(formatPatternSearch).toBeDefined();
    expect(lines[formatPatternSearch!.endLine - 1]?.trim()).toBe("}");
    expect(formatPatternSearch!.endLine - formatPatternSearch!.startLine).toBeGreaterThan(80);

    const executeUnfold = findSymbol(outline!.symbols, "executeUnfold");
    expect(executeUnfold?.exported).toBe(true);
    expect(executeUnfold?.endLine).toBe(lines.length);
    expect(lines[executeUnfold!.endLine - 1]?.trim()).toBe("}");

    // Every block symbol ends on a real closing line.
    for (const sym of outline!.symbols) {
      expect(sym.startLine).toBeGreaterThanOrEqual(1);
      expect(sym.endLine).toBeGreaterThanOrEqual(sym.startLine);
      expect(sym.endLine).toBeLessThanOrEqual(outline!.totalLines);
      if (sym.kind === "function" || sym.kind === "method" || sym.kind === "class" || sym.kind === "interface") {
        expect(lines[sym.endLine - 1]).toContain("}");
      }
    }
  });

  it("indexes class methods and multi-line const definitions in src/api-lane/tools.ts and src/core/snapshot.ts", () => {
    const toolsContent = fs.readFileSync(path.join(repoRoot, "src/api-lane/tools.ts"), "utf8");
    const toolsLines = toolsContent.split("\n");
    if (toolsLines.at(-1) === "") toolsLines.pop();
    const toolsOutline = extractFileOutline("src/api-lane/tools.ts", toolsContent)!;

    const coreDefs = findSymbol(toolsOutline.symbols, "CORE_TOOL_DEFINITIONS");
    expect(coreDefs?.kind).toBe("const");
    expect(toolsLines[coreDefs!.endLine - 1]?.trim()).toBe("]);");

    const codingTools = findSymbol(toolsOutline.symbols, "CodingTools");
    expect(codingTools?.kind).toBe("class");
    expect(toolsLines[codingTools!.endLine - 1]?.trim()).toBe("}");

    for (const methodName of ["execute", "authorize", "readFile", "editFile"]) {
      const m = findSymbol(toolsOutline.symbols, methodName, "CodingTools");
      expect(m?.kind).toBe("method");
      expect(toolsLines[m!.endLine - 1]?.trim()).toBe("}");
    }
    expect(findSymbol(toolsOutline.symbols, "authorize", "CodingTools")?.exported).toBe(false);
    expect(findSymbol(toolsOutline.symbols, "execute", "CodingTools")?.exported).toBe(true);

    const snapshotContent = fs.readFileSync(path.join(repoRoot, "src/core/snapshot.ts"), "utf8");
    const snapshotLines = snapshotContent.split("\n");
    if (snapshotLines.at(-1) === "") snapshotLines.pop();
    const snapshotOutline = extractFileOutline("src/core/snapshot.ts", snapshotContent)!;

    const diffMethod = findSymbol(snapshotOutline.symbols, "diff", "WorkspaceSnapshotService");
    expect(diffMethod?.kind).toBe("method");
    expect(snapshotLines[diffMethod!.endLine - 1]?.trim()).toBe("}");
  });
});

describe("extractFileOutline — TypeScript / JavaScript traps and features", () => {
  it("ignores fake declarations and braces inside strings, templates, regexes, and comments", () => {
    const code = [
      'import { real } from "./real.js";',
      "// export function lineCommentFake() {}",
      "/* export class BlockCommentFake {",
      "  fakeMethod() {}",
      "} */",
      'export const STR = "export function strFake() { return `}` }";',
      "export const TPL = `",
      "  export function templateFake() {",
      "    return 1;",
      "  }",
      "  ${(() => {",
      "    class NestedTemplateFake {}",
      "    return `export type DeepFake = { a: number }`;",
      "  })()}",
      "`;",
      "export const RE = /[+*}\\//\"`]/;",
      "export function realAfterTraps(x: number): number {",
      "  const inner = '}';",
      "  return x + inner.length;",
      "}",
    ].join("\n");

    const outline = extractFileOutline("traps.ts", code)!;
    const names = outline.symbols.map((s) => s.name);

    expect(names).toEqual(["STR", "TPL", "RE", "realAfterTraps"]);
    expect(names).not.toContain("lineCommentFake");
    expect(names).not.toContain("BlockCommentFake");
    expect(names).not.toContain("strFake");
    expect(names).not.toContain("templateFake");
    expect(names).not.toContain("NestedTemplateFake");
    expect(names).not.toContain("DeepFake");

    const realFn = findSymbol(outline.symbols, "realAfterTraps")!;
    expect(realFn.startLine).toBe(17);
    expect(realFn.endLine).toBe(20);
  });

  it("extracts imports, re-exports, abstract classes, enums, types, arrow functions, and methods", () => {
    const code = [
      "import {",
      "  alpha,",
      "  beta,",
      '} from "./multi.js";',
      'import "./side-effect.js";',
      'export * from "./star.js";',
      'export { foo, bar } from "./named.js";',
      "export type {",
      "  Baz,",
      '} from "./types.js";',
      "",
      "export const enum Mode {",
      "  Fast,",
      "  Safe,",
      "}",
      "",
      "export type Config = {",
      "  retries: number;",
      "};",
      "",
      "export abstract class BaseRunner {",
      "  protected count = 0;",
      "  constructor(initial: number) {",
      "    this.count = initial;",
      "  }",
      "  async run(input: string): Promise<void> {",
      "    if (input.length > 0) {",
      "      this.count += 1;",
      "    }",
      "  }",
      "  private reset(): void {",
      "    this.count = 0;",
      "  }",
      "}",
      "",
      "export const makeId = (prefix: string): string => {",
      "  return `${prefix}-1`;",
      "};",
      "",
      "export function identity(x: number): number { return x; }",
      "export const MAX_ITEMS = 50;",
    ].join("\n");

    const outline = extractFileOutline("module.ts", code)!;
    expect(outline.imports).toEqual(["./multi.js", "./side-effect.js"]);
    expect(outline.reExports).toEqual(["./star.js", "./named.js", "./types.js"]);

    expect(findSymbol(outline.symbols, "Mode")).toMatchObject({
      kind: "enum",
      exported: true,
      startLine: 12,
      endLine: 15,
    });
    expect(findSymbol(outline.symbols, "Config")).toMatchObject({
      kind: "type",
      exported: true,
      startLine: 17,
      endLine: 19,
    });
    expect(findSymbol(outline.symbols, "BaseRunner")).toMatchObject({
      kind: "class",
      exported: true,
      startLine: 21,
      endLine: 34,
    });
    expect(findSymbol(outline.symbols, "run", "BaseRunner")).toMatchObject({
      kind: "method",
      exported: true,
      startLine: 26,
      endLine: 30,
    });
    expect(findSymbol(outline.symbols, "reset", "BaseRunner")).toMatchObject({
      kind: "method",
      exported: false,
      startLine: 31,
      endLine: 33,
    });
    expect(findSymbol(outline.symbols, "makeId")).toMatchObject({
      kind: "function",
      exported: true,
      startLine: 36,
      endLine: 38,
    });
    expect(findSymbol(outline.symbols, "identity")).toMatchObject({
      kind: "function",
      exported: true,
      startLine: 40,
      endLine: 40,
    });
    expect(findSymbol(outline.symbols, "MAX_ITEMS")).toMatchObject({
      kind: "const",
      exported: true,
      startLine: 41,
      endLine: 41,
    });
  });

  it("caps long signatures cleanly and handles UTF-16 surrogate pairs", () => {
    const pad = "a".repeat(120);
    const code = `export function launch(${pad} = "🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀"): string {\n  return "ok";\n}\n`;
    const outline = extractFileOutline("long.ts", code)!;
    const sym = outline.symbols[0]!;
    expect(sym.signature.length).toBeLessThanOrEqual(140);
    expect(sym.signature.endsWith("...")).toBe(true);
    expect(sym.signature.endsWith("{")).toBe(false);
    // Ensure no lone high/low surrogate exists at the truncation boundary.
    const body = sym.signature.slice(0, -3);
    const lastCode = body.charCodeAt(body.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
  });

  it("gracefully caps endLine at totalLines for truncated files", () => {
    const code = "export function unclosed() {\n  const x = 1;\n  return x;\n";
    const outline = extractFileOutline("trunc.ts", code)!;
    expect(outline.symbols[0]).toMatchObject({
      name: "unclosed",
      startLine: 1,
      endLine: 3,
    });
  });
});

describe("extractFileOutline — Python, Go, Rust, C-family, Markdown", () => {
  it("parses Python classes, methods, async defs, imports, and skips triple-quoted docstrings", () => {
    const py = [
      "import os, sys as system",
      "from pathlib import Path",
      "",
      "class Worker:",
      '    """',
      "    def fake_in_docstring():",
      "        pass",
      '    """',
      "    def __init__(self, name: str):",
      "        self.name = name",
      "",
      "    async def run(self,",
      "                  limit: int) -> int:",
      "        # class FakeComment:",
      "        return limit",
      "",
      "def _helper(x):",
      "    return x + 1",
    ].join("\n");

    const outline = extractFileOutline("worker.py", py)!;
    expect(outline.lang).toBe("python");
    expect(outline.imports).toEqual(["os", "sys", "pathlib"]);
    expect(outline.symbols.map((s) => s.name)).toEqual([
      "Worker",
      "__init__",
      "run",
      "_helper",
    ]);

    expect(findSymbol(outline.symbols, "Worker")).toMatchObject({
      kind: "class",
      exported: true,
      startLine: 4,
      endLine: 15,
    });
    expect(findSymbol(outline.symbols, "__init__", "Worker")).toMatchObject({
      kind: "method",
      exported: false,
      startLine: 9,
      endLine: 10,
    });
    expect(findSymbol(outline.symbols, "run", "Worker")).toMatchObject({
      kind: "method",
      exported: true,
      startLine: 12,
      endLine: 15,
    });
    expect(findSymbol(outline.symbols, "_helper")).toMatchObject({
      kind: "function",
      exported: false,
      startLine: 17,
      endLine: 18,
    });
  });

  it("parses Go imports, structs, interfaces, methods, and ignores raw backtick strings", () => {
    const go = [
      "package server",
      "",
      "import (",
      '\t"context"',
      '\t"fmt"',
      ")",
      "",
      "type Handler interface {",
      "\tHandle(ctx context.Context) error",
      "}",
      "",
      "type Server struct {",
      "\tAddr string",
      "}",
      "",
      "func NewServer(addr string) *Server {",
      "\t_ = `func Fake() { }`",
      "\treturn &Server{Addr: addr}",
      "}",
      "",
      "func (s *Server) Start(meta interface{}) error {",
      '\tfmt.Println(s.Addr, meta)',
      "\treturn nil",
      "}",
      "",
      "func helper() {}",
    ].join("\n");

    const outline = extractFileOutline("server.go", go)!;
    expect(outline.lang).toBe("go");
    expect(outline.imports).toEqual(["context", "fmt"]);
    expect(outline.symbols.map((s) => s.name)).toEqual([
      "Handler",
      "Server",
      "NewServer",
      "Start",
      "helper",
    ]);
    expect(findSymbol(outline.symbols, "Handler")).toMatchObject({
      kind: "interface",
      exported: true,
      startLine: 8,
      endLine: 10,
    });
    expect(findSymbol(outline.symbols, "Server")).toMatchObject({
      kind: "struct",
      exported: true,
      startLine: 12,
      endLine: 14,
    });
    expect(findSymbol(outline.symbols, "Start", "Server")).toMatchObject({
      kind: "method",
      exported: true,
      startLine: 21,
      endLine: 24,
    });
    expect(findSymbol(outline.symbols, "helper")).toMatchObject({
      kind: "function",
      exported: false,
      startLine: 26,
      endLine: 26,
    });
  });

  it("parses Rust use/pub use, struct, trait, impl, pub fn, and handles lifetimes and raw strings", () => {
    const rs = [
      "use std::fmt;",
      "pub use crate::types::Item;",
      "/* outer /* inner pub fn fake_comment() {} */ still comment */",
      "",
      "pub struct Holder<'a> {",
      "    text: &'a str,",
      "}",
      "",
      "pub trait Render {",
      "    fn render(&self) -> String;",
      "}",
      "",
      "impl<'a> Holder<'a> {",
      "    pub fn new(text: &'a str) -> Self {",
      '        let _ = r#"pub fn fake_raw() {}"#;',
      "        Self { text }",
      "    }",
      "}",
      "",
      "pub async fn run_all() {",
      "    let _ = fmt::Error;",
      "}",
    ].join("\n");

    const outline = extractFileOutline("holder.rs", rs)!;
    expect(outline.lang).toBe("rust");
    expect(outline.imports).toEqual(["std::fmt"]);
    expect(outline.reExports).toEqual(["crate::types::Item"]);
    expect(outline.symbols.map((s) => s.name)).not.toContain("fake_comment");
    expect(outline.symbols.map((s) => s.name)).not.toContain("fake_raw");

    expect(findSymbol(outline.symbols, "Holder")).toMatchObject({
      kind: "struct",
      exported: true,
      startLine: 5,
      endLine: 7,
    });
    expect(findSymbol(outline.symbols, "Render")).toMatchObject({
      kind: "trait",
      exported: true,
      startLine: 9,
      endLine: 11,
    });
    expect(findSymbol(outline.symbols, "Holder<'a>")).toMatchObject({
      kind: "impl",
      startLine: 13,
      endLine: 18,
    });
    expect(findSymbol(outline.symbols, "new", "Holder<'a>")).toMatchObject({
      kind: "method",
      exported: true,
      startLine: 14,
      endLine: 17,
    });
    expect(findSymbol(outline.symbols, "run_all")).toMatchObject({
      kind: "function",
      exported: true,
      startLine: 20,
      endLine: 22,
    });
  });

  it("parses C-family classes, structs, includes, imports, and methods", () => {
    const java = [
      "import java.util.List;",
      "",
      "public class Greeter {",
      "    public String greet(String name) {",
      '        return "hi " + name;',
      "    }",
      "    private void log(List<String> items) {",
      "        return;",
      "    }",
      "}",
    ].join("\n");

    const jOutline = extractFileOutline("Greeter.java", java)!;
    expect(jOutline.lang).toBe("c_family");
    expect(jOutline.imports).toEqual(["java.util.List"]);
    expect(findSymbol(jOutline.symbols, "Greeter")).toMatchObject({
      kind: "class",
      exported: true,
      startLine: 3,
      endLine: 10,
    });
    expect(findSymbol(jOutline.symbols, "greet", "Greeter")).toMatchObject({
      kind: "method",
      exported: true,
      startLine: 4,
      endLine: 6,
    });

    const cpp = [
      "#include <vector>",
      '#include "widget.h"',
      "class Forward;",
      "struct Point {",
      "    int x;",
      "    int y;",
      "};",
      'const char* raw = R"(class FakeRaw {})";',
      "void Widget::render(int width) {",
      "    return;",
      "}",
    ].join("\n");

    const cOutline = extractFileOutline("widget.cpp", cpp)!;
    expect(cOutline.imports).toEqual(["vector", "widget.h"]);
    expect(cOutline.symbols.map((s) => s.name)).toEqual(["Point", "render"]);
    expect(findSymbol(cOutline.symbols, "render", "Widget")).toMatchObject({
      kind: "method",
      startLine: 9,
      endLine: 11,
    });
  });

  it("parses Markdown headings with section ranges and skips headings in code fences", () => {
    const md = [
      "# Title",
      "intro",
      "## Section A",
      "```bash",
      "# not a heading",
      "echo hi",
      "```",
      "### Sub A1",
      "detail",
      "## Section B",
      "end",
    ].join("\n");

    const outline = extractFileOutline("GUIDE.md", md)!;
    expect(outline.lang).toBe("markdown");
    expect(outline.symbols).toEqual([
      {
        kind: "heading",
        name: "Title",
        exported: true,
        startLine: 1,
        endLine: 11,
        signature: "# Title",
      },
      {
        kind: "heading",
        name: "Section A",
        exported: true,
        startLine: 3,
        endLine: 9,
        signature: "## Section A",
        parent: "Title",
      },
      {
        kind: "heading",
        name: "Sub A1",
        exported: true,
        startLine: 8,
        endLine: 9,
        signature: "### Sub A1",
        parent: "Section A",
      },
      {
        kind: "heading",
        name: "Section B",
        exported: true,
        startLine: 10,
        endLine: 11,
        signature: "## Section B",
        parent: "Title",
      },
    ]);
  });
});

describe("shouldAutoOutline and formatFileOutline", () => {
  it("enforces AUTO_OUTLINE_MIN_LINES and AUTO_OUTLINE_MIN_SYMBOLS thresholds", () => {
    expect(AUTO_OUTLINE_MIN_LINES).toBe(350);
    expect(AUTO_OUTLINE_MIN_SYMBOLS).toBe(3);

    const shortCode = "export function a() {}\nexport function b() {}\nexport function c() {}\n";
    expect(shouldAutoOutline("short.ts", shortCode)).toBe(false);

    const longFewSymbols = `export function only() {\n${"  const x = 1;\n".repeat(360)}}\n`;
    expect(shouldAutoOutline("few.ts", longFewSymbols)).toBe(false);

    const longEnough = [
      "export function a() {}",
      "export function b() {}",
      "export function c() {",
      ..."  const x = 1;\n".repeat(360).trimEnd().split("\n"),
      "}",
    ].join("\n");
    expect(shouldAutoOutline("big.ts", longEnough)).toBe(true);
    expect(shouldAutoOutline("big.log", longEnough)).toBe(false);
    expect(shouldAutoOutline("big.json", longEnough)).toBe(false);
  });

  it("formats auto vs explicit mode with required accuracy banner, capped imports, indented methods, and head lines", () => {
    const imports = Array.from({ length: 18 }, (_, i) => `import { m${i} } from "./m${i}.js";`);
    const lines = [
      ...imports,
      'export * from "./re.js";',
      "export class Box {",
      "  open(): number {",
      "    return 1;",
      "  }",
      "}",
      ...Array.from({ length: 20 }, (_, i) => `// pad ${i}`),
    ];
    const content = lines.join("\n");
    const outline = extractFileOutline("src/box.ts", content)!;

    const autoText = formatFileOutline({
      relPath: "src/box.ts",
      content,
      outline,
      mode: "auto",
    });

    expect(autoText).toContain(
      `[OUTLINE ONLY — implementation bodies omitted | src/box.ts (${outline.totalLines} lines)]`,
    );
    expect(autoText).toContain(
      'Read exact lines with read_file({ path: "src/box.ts", startLine: N, endLine: M }) before editing or claiming behavior, or pass full: true.',
    );
    expect(autoText).toContain("Imports (18):");
    expect(autoText).toContain("(+3 more)");
    expect(autoText).toContain("Re-exports (1): ./re.js");
    expect(autoText).toContain("  L20-L24  class export class Box [export]");
    expect(autoText).toContain("    L21-L23  method open(): number [export]");
    expect(autoText).toContain("Head (lines 1-30):");
    expect(autoText).toContain('1: import { m0 } from "./m0.js";');
    expect(autoText).not.toContain("31: ");

    const explicitText = formatFileOutline({
      relPath: "src/box.ts",
      content,
      outline,
      mode: "explicit",
    });
    expect(explicitText.startsWith(`[outline | src/box.ts (${outline.totalLines} lines, ts)]`)).toBe(true);
    expect(explicitText).toContain("Imports (18):");
    expect(explicitText).toContain("L20-L24");
    expect(explicitText).not.toContain("Head (lines 1-");
  });
});
