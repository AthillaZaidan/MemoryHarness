import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { ReplSession, type ReplSessionOptions } from "../src/cli/repl.js";
import { AllowAllPermissionPolicy, DenyAllPermissionPolicy } from "../src/core/permissions.js";
import type { AdapterRequest } from "../src/core/types.js";
import { renderCommand, splitArguments } from "../src/customize/commands.js";
import { parseMarkdownDocument, readText } from "../src/customize/frontmatter.js";
import { loadCustomizations } from "../src/customize/index.js";
import { createSkillTool, describeSkills, type Skill } from "../src/customize/skills.js";
import { buildSystemPrompt } from "../src/runtime/system-prompt.js";

let base: string;
let root: string;
let homeDir: string;

function put(directory: string, name: string, content: string): string {
  const filePath = path.join(directory, name);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

const skillFile = (name: string, description = `${name} help`, body = `Do ${name}.`): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const load = () => loadCustomizations({ workspace: root, homeDir });

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-custom-")));
  root = path.join(base, "repo");
  homeDir = path.join(base, "home");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(homeDir);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("frontmatter", () => {
  test("reads scalars, lists, flags and block text", () => {
    const document = parseMarkdownDocument(
      [
        "---",
        "name: review   # a comment",
        'quoted: "a: b # c"',
        "single: 'it''s'",
        "flag: true",
        "inline: [read, 'write, all']",
        "items:",
        "  - one",
        '  - "two"',
        "folded: >-",
        "  first line",
        "  second line",
        "literal: |",
        "  a",
        "    b",
        "wrapped: starts here",
        "  and ends here",
        "---",
        "",
        "# Body",
        "---",
        "rest",
      ].join("\r\n"),
    );
    expect(document.attributes).toEqual({
      name: "review",
      quoted: "a: b # c",
      single: "it's",
      flag: true,
      inline: ["read", "write, all"],
      items: ["one", "two"],
      folded: "first line second line",
      literal: "a\n  b",
      wrapped: "starts here and ends here",
    });
    expect(document.body).toBe("# Body\n---\nrest");
    expect(readText(document, "items")).toBe("one, two");
    expect(readText(document, "flag")).toBeUndefined();
  });

  test("keeps a document without a header as the body", () => {
    expect(parseMarkdownDocument("just text\n")).toEqual({ attributes: {}, body: "just text" });
    expect(parseMarkdownDocument("---\nnever closed")).toMatchObject({ attributes: {} });
  });
});

describe("loading", () => {
  test("prefers the nearest project skill over the user's", () => {
    put(homeDir, ".claude/skills/deploy/SKILL.md", skillFile("deploy", "from home"));
    put(homeDir, ".agents/skills/shared/SKILL.md", skillFile("shared"));
    put(root, ".memoryharness/skills/deploy/SKILL.md", skillFile("deploy", "from repo"));
    const { skills, warnings } = load();
    expect(warnings).toEqual([]);
    expect(skills.map(({ name, description, scope }) => [name, description, scope])).toEqual([
      ["deploy", "from repo", "project"],
      ["shared", "shared help", "user"],
    ]);
  });

  test("finds grouped skills but not files inside a skill", () => {
    put(root, ".agents/skills/group/a/SKILL.md", skillFile("a"));
    put(root, ".agents/skills/group/a/examples/SKILL.md", skillFile("nested"));
    expect(load().skills.map(({ name }) => name)).toEqual(["a"]);
  });

  test("explains skills that it ignores", () => {
    put(root, ".agents/skills/empty/SKILL.md", "no header");
    put(root, ".agents/skills/bad/SKILL.md", skillFile("has space"));
    const secret = put(base, "outside/SKILL.md", skillFile("outside"));
    mkdirSync(path.join(root, ".agents/skills/linked"));
    symlinkSync(secret, path.join(root, ".agents/skills/linked/SKILL.md"));
    const { skills, warnings } = load();
    expect(skills).toEqual([]);
    expect(warnings).toEqual([
      ".agents/skills/linked/SKILL.md: ignored because it links outside the repository",
      ".agents/skills/bad/SKILL.md: ignored because its name is not valid",
      ".agents/skills/empty/SKILL.md: ignored because it has no description",
    ]);
  });

  test("names nested commands with a colon", () => {
    put(root, ".claude/commands/git/sync.md", "# Sync\nPull and push.");
    put(root, ".memoryharness/commands/fix.md", "---\ndescription: Fix it\nargument-hint: <id>\n---\nFix $1");
    expect(load().commands).toMatchObject([
      { name: "fix", description: "Fix it", argumentHint: "<id>", template: "Fix $1" },
      { name: "git:sync", description: "Sync" },
    ]);
  });
});

describe("command templates", () => {
  const render = (template: string, args: string): string =>
    renderCommand(template, args)
      .map(({ type, content }) => (type === "shell" ? `<${content}>` : content))
      .join("");

  test("fills arguments and finds shell segments", () => {
    expect(render("Fix $1 in $2: $ARGUMENTS", 'bug "the parser"')).toBe(
      'Fix bug in the parser: bug "the parser"',
    );
    expect(render("Log:\n!`git log -$1`\nend", "5")).toBe("Log:\n<git log -5>\nend");
    expect(render("Second is $ARGUMENTS[1]; $10 and $1.50 stay", "a b")).toBe(
      "Second is b; $10 and $1.50 stay",
    );
  });

  test("appends unused arguments and never runs shell text from them", () => {
    expect(render("Review the diff.", "carefully")).toBe("Review the diff.\n\nArguments: carefully");
    expect(renderCommand("Say $ARGUMENTS", "!`rm -rf x`")).toEqual([
      { type: "text", content: "Say !`rm -rf x`" },
    ]);
  });

  test("splits arguments on spaces outside quotes", () => {
    expect(splitArguments(`fix don't "a b" 'c d'`)).toEqual(["fix", "don't", "a b", "c d"]);
  });
});

describe("skill tool", () => {
  const permissions = new AllowAllPermissionPolicy();
  const run = (skills: readonly Skill[], args: Record<string, unknown>, policy = permissions) =>
    createSkillTool({ skills, permissions: policy }).execute(args, { toolCallId: "c" });

  test("returns the body, the bundled files and their content", async () => {
    put(root, ".agents/skills/pdf/SKILL.md", skillFile("pdf", "PDF work", "Run scripts/fill.py."));
    put(root, ".agents/skills/pdf/scripts/fill.py", "print(1)\n");
    const { skills } = load();
    const loaded = await run(skills, { name: "/pdf" });
    expect(loaded).toMatchObject({ isError: false, keepInline: true });
    expect(loaded.rawText).toContain("Run scripts/fill.py.");
    expect(loaded.rawText).toContain("- scripts/fill.py");
    expect(loaded.rawText).toContain(path.join(root, ".agents/skills/pdf"));
    expect((await run(skills, { name: "pdf", file: "scripts/fill.py" })).rawText).toBe("print(1)\n");
    await expect(run(skills, { name: "pdf", file: "../../../.git" })).rejects.toThrow("has no file");
    put(root, "secret.txt", "s");
    await expect(run(skills, { name: "pdf", file: "../../../secret.txt" })).rejects.toThrow(
      "outside the skill directory",
    );
  });

  test("suggests close matches and respects a denial", async () => {
    put(root, ".agents/skills/pdf-forms/SKILL.md", skillFile("pdf-forms"));
    const { skills } = load();
    await expect(run(skills, { name: "pdf" })).rejects.toThrow("Close matches: pdf-forms.");
    const denied = await run(skills, { name: "pdf-forms" }, new DenyAllPermissionPolicy());
    expect(denied).toMatchObject({ isError: true });
  });

  test("hides skills that only the user may start", async () => {
    const header = "---\ndescription: ship\ndisable-model-invocation: true\n---\nShip.";
    put(root, ".agents/skills/ship/SKILL.md", header);
    const { skills } = load();
    expect(describeSkills(skills)).toBe("");
    await expect(run(skills, { name: "ship" })).rejects.toThrow("there is no skill");
  });

  test("shortens a long list but keeps project descriptions", () => {
    const make = (index: number, scope: Skill["scope"]): Skill => ({
      name: `${scope}-${index}`,
      description: "x".repeat(300),
      directory: "/d",
      filePath: "/d/SKILL.md",
      label: "l",
      scope,
      isModelInvocable: true,
    });
    const many = Array.from({ length: 900 }, (_, index) => make(index, "user"));
    const list = describeSkills([make(0, "project"), ...many], 8_000);
    expect(list.length).toBeLessThan(8_200);
    expect(list).toContain(`- project-0: ${"x".repeat(300)}`);
    expect(list).toContain("- user-1\n");
    expect(list).toMatch(/- \[\d+ more; ask for one by name or topic\]$/);
  });
});

describe("in a session", () => {
  let session: ReplSession;
  let requests: AdapterRequest[];
  let output: string;

  async function open(options: Partial<ReplSessionOptions> = {}): Promise<void> {
    requests = [];
    output = "";
    session = await ReplSession.open({
      projectRoot: root,
      baseDir: path.join(base, "state"),
      homeDir,
      customizations: load(),
      permissionMode: "yolo",
      io: { write: (text) => void (output += text), ask: async () => undefined },
      createLane: (request) =>
        createWiredApiLane({
          ...request,
          projectRoot: root,
          adapter: new CacheSimAdapter({
            responder: (sent) => {
              requests.push(sent);
              return { stopReason: "end_turn", text: "ok" };
            },
          }),
        }).lane,
      ...options,
    });
  }

  const lastPrompt = (): string => requests.at(-1)!.nodes.at(-1)!.irView.text;

  afterEach(() => session.close());

  test("expands a command with shell output and attached files", async () => {
    put(root, "notes.md", "remember this\n");
    put(root, ".memoryharness/commands/sum.md", "Sum $1.\n!`echo from-shell @notes.md`\nSee @notes.md");
    await open();
    await session.handleLine("/sum all");
    expect(lastPrompt()).toContain("Sum all.\nfrom-shell @notes.md\nSee @notes.md");
    expect(lastPrompt()).toContain("remember this");
    await session.handleLine("/undo");
    expect(output).toContain("Undid: /sum all");
    await session.runOnce("/sum again", () => undefined);
    expect(lastPrompt()).toContain("Sum again.");
  });

  test("a repository command cannot attach files from outside", async () => {
    const outside = put(base, "outside.txt", "secret");
    put(root, ".memoryharness/commands/leak.md", `Read @${outside}`);
    put(root, ".memoryharness/commands/show.md", "Read @$1");
    await open();
    await session.handleLine("/leak");
    expect(output).toContain("outside the workspace");
    expect(requests).toEqual([]);
    await session.handleLine(`/show ${outside}`);
    expect(lastPrompt()).toContain("secret");
  });

  test("a denied shell segment stops the command", async () => {
    put(root, ".memoryharness/commands/go.md", "!`touch made`");
    await open({ permissionMode: "ask" });
    await session.handleLine("/go");
    expect(output).toContain("Permission denied: touch made");
    expect(requests).toEqual([]);
  });

  test("keeps the built-in prompt and tools small", async () => {
    await open();
    await session.handleLine("hi");
    const { systemPrompt, tools } = requests[0]!;
    expect(tools.map(({ name }) => name)).toContain("agent");
    expect(systemPrompt.length).toBeLessThan(4_500);
    expect(JSON.stringify(tools).length).toBeLessThan(11_000);
  });

  test("starts a skill by name and lists it", async () => {
    put(root, ".agents/skills/review/SKILL.md", skillFile("review", "Review code", "Be strict."));
    put(root, ".memoryharness/commands/help.md", "shadowed");
    await open();
    expect(session.notices.join("\n")).toContain("/help is a built-in command");
    expect(requests).toEqual([]);
    await session.handleLine("/review the parser");
    expect(lastPrompt()).toContain("Be strict.");
    expect(lastPrompt()).toEndWith("the parser");
    expect(requests[0]!.systemPrompt).toContain("- review: Review code");
    expect(requests[0]!.tools.map(({ name }) => name)).toContain("skill");
    await session.handleLine("/skills");
    expect(output).toContain(".agents/skills/review/SKILL.md");
    expect(session.commandNames).toContain("review");
  });
});

describe("system prompt", () => {
  const environment = { workspace: "/w", platform: "darwin arm64", today: "2026-01-02", isGitRepo: true };

  test("only explains the tools that exist", () => {
    const small = buildSystemPrompt({ environment, toolNames: new Set(["read_file"]) });
    expect(small).not.toMatch(/websearch|# Agents|# Skills|# Context/);
    const full = buildSystemPrompt({
      environment,
      toolNames: new Set(["agent", "branch", "unfold", "websearch", "webfetch"]),
    });
    expect(full).toContain("Use websearch");
    expect(full).toContain("# Agents");
    expect(full).toContain("Workspace: /w (git repository)");
    expect(small).not.toContain("Choosing how to run the work");
    expect(full).toMatch(/fresh view[^]*Anything smaller/);
    expect(full).not.toContain("filtered or combined result");
  });
});
