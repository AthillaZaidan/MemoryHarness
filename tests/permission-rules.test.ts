import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RulePermissionPolicy, type PromptDetails } from "../src/core/permission-policy.js";
import {
  evaluateRules,
  matchesWildcard,
  parsePermissionRules,
  suggestGrants,
  type PermissionRule,
} from "../src/core/permission-rules.js";
import { ProjectGrants, projectStatePath } from "../src/core/project-grants.js";
import { analyzeShell, normalizeShellSegment } from "../src/core/shell-syntax.js";
import type {
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
} from "../src/core/types.js";

const shell = (command: string): PermissionRequest => ({
  toolName: "run_shell",
  target: command,
  reason: "test",
  args: {},
  grantScope: `run_shell:${command}`,
});
const edit = (target: string): PermissionRequest => ({
  toolName: "edit_file",
  target,
  reason: "test",
  args: {},
  grantScope: "edit_file:/work",
});
const rules = (value: unknown): PermissionRule[] => parsePermissionRules(value)!;
const decide = (command: string, user: unknown, workspace: unknown = {}, grants: unknown = {}) =>
  evaluateRules(
    { user: rules(user), workspace: rules(workspace), grants: rules(grants) },
    shell(command),
  );

describe("shell analysis", () => {
  test.each([
    ["git status && rm -rf /", ["git status", "rm -rf /"]],
    ["a | b; c & d\ne", ["a", "b", "c", "d", "e"]],
    ["echo 'a;b' \"c && d\" e\\;f", ["echo 'a;b' \"c && d\" e\\;f"]],
    ["ls 2>&1 | grep x >/dev/null", ["ls 2>&1", "grep x >/dev/null"]],
    ["ls # rm x\npwd", ["ls", "pwd"]],
  ])("splits %j", (command, segments) => {
    expect(analyzeShell(command)).toEqual({ segments, isOpaque: false, writesFiles: false });
  });

  test.each(["echo $(rm x)", "echo `rm x`", "(cd a; ls)", "cat <(ls)", "cat <<X\nX", "echo 'x"])(
    "treats %j as opaque",
    (command) => {
      expect(analyzeShell(command).isOpaque).toBe(true);
    },
  );

  test.each(["echo x > a", "echo x >> a", "ls &> a", "ls >| a", "ls >&a"])(
    "sees that %j writes a file",
    (command) => {
      expect(analyzeShell(command).writesFiles).toBe(true);
    },
  );

  test.each([
    ["sudo -n git -C /x push origin", "git push origin"],
    ["FOO=1 env git push", "git push"],
    ["/usr/bin/git -c a=b push", "git push"],
    ["nohup npm test", "npm test"],
  ])("normalizes %j", (segment, expected) => {
    expect(normalizeShellSegment(segment)).toBe(expected);
  });
});

describe("permission rules", () => {
  test.each([
    ["git push *", "git push", true],
    ["git push *", "git push origin main", true],
    ["git push *", "git pushx", false],
    ["*.ts", "src/a.ts", true],
    ["a.b", "axb", false],
    ["a?c", "abc", true],
    ["*", "any\nthing", true],
  ])("wildcard %j against %j", (pattern, value, expected) => {
    expect(matchesWildcard(pattern, value)).toBe(expected);
  });

  test("rejects malformed rules", () => {
    for (const value of [[], "allow", { a: "maybe" }, { a: { b: 1 } }, { a: { "": "allow" } }]) {
      expect(parsePermissionRules(value)).toBeUndefined();
    }
  });

  test("the last matching rule wins within a layer", () => {
    const user = { run_shell: { "*": "ask", "git *": "allow", "git push *": "ask" } };
    expect(decide("git status", user)).toBe("allow");
    expect(decide("git push origin", user)).toBe("ask");
    expect(decide("npm test", user)).toBe("ask");
    expect(decide("npm test", {})).toBeUndefined();
  });

  test("a chained command needs every part allowed", () => {
    const user = { run_shell: { "git *": "allow", "rm *": "deny" } };
    expect(decide("git status && git diff", user)).toBe("allow");
    expect(decide("git status && npm test", user)).toBeUndefined();
    expect(decide("git status; rm -rf x", user)).toBe("deny");
    expect(decide("git log > out.txt", user)).toBeUndefined();
    expect(decide("git log $(cat x)", user)).toBeUndefined();
    expect(decide("git log \"$(rm x)\"", user)).toBe("deny");
  });

  test("wrappers and git options do not hide a restricted command", () => {
    const user = { run_shell: { "*": "allow", "git push *": "ask", "rm *": "deny" } };
    expect(decide("git -C other push", user)).toBe("ask");
    expect(decide("FOO=1 sudo rm x", user)).toBe("deny");
    expect(decide("ls | xargs rm", user)).toBe("deny");
  });

  test("grants override ask but never deny", () => {
    const grants = { run_shell: { "git push *": "allow" } };
    expect(decide("git push", { run_shell: { "git push *": "ask" } }, {}, grants)).toBe("allow");
    expect(decide("git push -f", { run_shell: { "git push -f*": "deny" } }, {}, grants)).toBe("deny");
    expect(decide("git push", {}, { run_shell: "deny" }, grants)).toBe("deny");
  });

  test("a workspace rule can only make the user's rules stricter", () => {
    expect(decide("npm test", { run_shell: "allow" }, { run_shell: "ask" })).toBe("ask");
    expect(decide("npm test", { run_shell: "deny" }, { run_shell: "ask" })).toBe("deny");
  });

  test.each([
    ["git push origin main", ["git push *"]],
    ["npm run build -- --watch", ["npm run build *"]],
    ["npm test && git status", ["npm test *", "git status *"]],
    ["ls -la", ["ls *"]],
    ["rm -rf dist", ["rm -rf dist"]],
    ["python -c 'x'", ["python -c 'x'"]],
    ["echo x > a", ["echo x > a"]],
    ["git -C a status", ["git -C a status"]],
    ["rm *.log", ["rm *.log"]],
    ["npm run te*", ["npm run te*"]],
  ])("suggests patterns for %j", (command, patterns) => {
    expect(suggestGrants(shell(command)).map(({ pattern }) => pattern)).toEqual(patterns);
  });
});

describe("a saved approval", () => {
  test.each([
    ["rm *.log", "rm -rf src debug.log"],
    ["rm *", "rm -rf src"],
    ["rm a?", "rm ab"],
    ["npm run te*", "npm run terrible"],
    ["git -C * status", "git -C /x push && git status"],
    ["echo x > *", "echo x > a"],
  ])("of %j does not cover %j", (approved, other) => {
    const grants = suggestGrants(shell(approved));
    const layers = { user: [], workspace: [], grants };
    expect(evaluateRules(layers, shell(approved))).toBe("allow");
    expect(evaluateRules(layers, shell(other))).toBeUndefined();
  });

  test.each([
    ["git push origin", "git push -u origin x"],
    ["ls *.ts", "ls -la"],
    ["npm test && git status", "git status -s && npm test"],
  ])("of %j covers %j", (approved, other) => {
    const grants = suggestGrants(shell(approved));
    expect(evaluateRules({ user: [], workspace: [], grants }, shell(other))).toBe("allow");
  });
});

describe("RulePermissionPolicy", () => {
  let baseDir: string;
  let asked: { request: PermissionRequest; details: PromptDetails }[];
  let replies: PermissionDecision[];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), "mh-rules-"));
    asked = [];
    replies = [];
  });
  afterEach(() => rmSync(baseDir, { recursive: true, force: true }));

  function createPolicy(mode: PermissionMode, user: unknown = {}, workspace: unknown = {}) {
    return new RulePermissionPolicy({
      mode,
      userRules: rules(user),
      workspaceRules: rules(workspace),
      grants: new ProjectGrants({ projectRoot: "/work", baseDir }),
      prompt: async (request, details) => {
        asked.push({ request, details });
        await Promise.resolve();
        return replies.shift() ?? "deny";
      },
    });
  }

  test.each([
    ["ask", "deny", "deny"],
    ["auto-read", "deny", "deny"],
    ["allow-session", "allow_session", "deny"],
    ["yolo", "allow", "allow"],
  ] as const)("mode %s", async (mode, onEdit, onShell) => {
    const policy = createPolicy(mode);
    expect(await policy.check(edit("a.ts"))).toBe(onEdit);
    expect(await policy.check(shell("ls"))).toBe(onShell);
    expect(await policy.check({ ...edit("a.ts"), toolName: "read_file" })).toBe("allow");
    expect(asked).toHaveLength(mode === "ask" ? 2 : mode === "allow-session" ? 1 : 0);
  });

  test("ask and deny rules hold in yolo", async () => {
    const policy = createPolicy("yolo", { run_shell: { "git push *": "ask", "rm *": "deny" } });
    expect(await policy.check(shell("git push"))).toBe("deny");
    expect(asked).toHaveLength(1);
    expect(await policy.check(shell("rm x"))).toBe("deny");
    expect(asked).toHaveLength(1);
    expect(await policy.check(shell("ls"))).toBe("allow");
  });

  test("an allow rule does not open a read-only session", async () => {
    const policy = createPolicy("auto-read", { run_shell: "allow", webfetch: "allow" });
    expect(await policy.check(shell("ls"))).toBe("deny");
    const fetch = { ...edit("example.com"), toolName: "webfetch", access: "network" } as const;
    expect(await policy.check(fetch)).toBe("allow");
  });

  test("a session answer to an ask rule covers only that target", async () => {
    const policy = createPolicy("ask", { edit_file: { "secrets/*": "ask" } });
    replies = ["allow_session"];
    expect(await policy.check(edit("secrets/a"))).toBe("allow_session");
    expect(await policy.check(edit("secrets/a"))).toBe("allow_session");
    expect(await policy.check(edit("secrets/b"))).toBe("deny");
    expect(await policy.check(edit("src/b"))).toBe("deny");
    expect(asked[0]!.request.grantScope).toBe("secrets/a");
  });

  test("a project answer is stored privately and shared by later sessions", async () => {
    replies = ["allow_project"];
    expect(await createPolicy("ask").check(shell("git push origin"))).toBe("allow_project");
    expect(asked[0]!.details.grants.map(({ pattern }) => pattern)).toEqual(["git push *"]);
    expect(await createPolicy("ask").check(shell("git push -u origin x"))).toBe("allow");
    const file = projectStatePath("/work", "permissions.json", baseDir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("parallel requests are asked one at a time and reuse earlier answers", async () => {
    const policy = createPolicy("ask");
    replies = ["allow_session"];
    const results = await Promise.all([policy.check(edit("a")), policy.check(edit("b"))]);
    expect(results).toEqual(["allow_session", "allow_session"]);
    expect(asked).toHaveLength(1);
  });

  test("an agent policy labels requests and can be read-only", async () => {
    const policy = createPolicy("yolo");
    expect(await policy.forAgent({ agent: "a", isReadOnly: true }).check(edit("a"))).toBe("deny");
    expect(await policy.forAgent({ agent: "a" }).check(edit("a"))).toBe("allow");
    policy.setMode("ask");
    await policy.forAgent({ agent: "a" }).check(edit("a"));
    expect(asked[0]!.request.agent).toBe("a");
  });
});
