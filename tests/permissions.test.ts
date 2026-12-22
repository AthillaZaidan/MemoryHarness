import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AllowAllPermissionPolicy,
  DenyAllPermissionPolicy,
  InteractivePermissionPolicy,
  ProtectedPathError,
  WorkspaceEscapeError,
  assertWritableWorkspacePath,
  assertWithinWorkspace,
  sanitizeShellEnv,
} from "../src/core/permissions.js";
import type { PermissionDecision, PermissionRequest } from "../src/core/types.js";

const request = (toolName: string): PermissionRequest => ({
  toolName,
  target: "x",
  reason: "test",
  args: {},
});

function scripted(...decisions: PermissionDecision[]) {
  const asked: string[] = [];
  const policy = new InteractivePermissionPolicy(async (req) => {
    asked.push(req.toolName);
    return decisions.shift() ?? "deny";
  });
  return { policy, asked };
}

describe("permission policies", () => {
  test("auto-allows reads without prompting", async () => {
    const { policy, asked } = scripted();
    for (const tool of ["read_file", "grep", "glob", "unfold"]) {
      expect(await policy.check(request(tool))).toBe("allow");
    }
    expect(asked).toEqual([]);
  });

  test("caches allow_session per tool only", async () => {
    const { policy, asked } = scripted("allow_session", "allow", "deny");
    expect(await policy.check(request("run_shell"))).toBe("allow_session");
    expect(await policy.check(request("run_shell"))).toBe("allow_session");
    expect(await policy.check(request("edit_file"))).toBe("allow");
    expect(await policy.check(request("edit_file"))).toBe("deny");
    expect(asked).toEqual(["run_shell", "edit_file", "edit_file"]);
  });

  test("limits a session grant to its scope", async () => {
    const { policy, asked } = scripted("allow_session", "deny", "allow_session");
    const scoped = (toolName: string, grantScope: string) =>
      policy.check({ ...request(toolName), grantScope });
    expect(await scoped("run_shell", "run_shell:ls")).toBe("allow_session");
    expect(await scoped("run_shell", "run_shell:ls")).toBe("allow_session");
    expect(await scoped("run_shell", "run_shell:rm -rf .")).toBe("deny");
    expect(await scoped("edit_file", "edit_file:/work")).toBe("allow_session");
    expect(await scoped("edit_file", "edit_file:/work")).toBe("allow_session");
    expect(asked).toEqual(["run_shell", "run_shell", "edit_file"]);
  });

  test("prompts for unknown tools", async () => {
    const { policy, asked } = scripted("deny");
    expect(await policy.check(request("mystery"))).toBe("deny");
    expect(asked).toEqual(["mystery"]);
  });

  test("fixed policies always return the same decision", async () => {
    expect(await new AllowAllPermissionPolicy().check()).toBe("allow");
    expect(await new DenyAllPermissionPolicy().check()).toBe("deny");
  });
});

describe("assertWithinWorkspace", () => {
  let base: string;
  let root: string;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-perm-")));
    root = path.join(base, "work");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(base, "work-sibling"));
    writeFileSync(path.join(root, "src", "a.ts"), "a");
    writeFileSync(path.join(base, "secret"), "s");
    symlinkSync(base, path.join(root, "escape"));
    symlinkSync(path.join(root, "src"), path.join(root, "inner"));
    symlinkSync(path.join(base, "not-yet"), path.join(root, "dangling"));
    symlinkSync(root, path.join(base, "root-link"));
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  test("resolves existing and not-yet-created paths inside the root", () => {
    expect(assertWithinWorkspace(root, "src/a.ts")).toBe(path.join(root, "src/a.ts"));
    expect(assertWithinWorkspace(root, "new/deep/b.ts")).toBe(path.join(root, "new/deep/b.ts"));
    expect(assertWithinWorkspace(root, "inner/new.ts")).toBe(path.join(root, "src/new.ts"));
    expect(assertWithinWorkspace(root, "..hidden")).toBe(path.join(root, "..hidden"));
    expect(assertWithinWorkspace(root, ".")).toBe(root);
  });

  test("accepts absolute paths through a symlinked root", () => {
    const link = path.join(base, "root-link");
    expect(assertWithinWorkspace(link, path.join(link, "src/a.ts"))).toBe(
      path.join(root, "src/a.ts"),
    );
  });

  test("rejects traversal, siblings, and symlink escapes", () => {
    for (const target of [
      "../secret",
      path.join(base, "work-sibling"),
      "/etc/hosts",
      "escape/secret",
      "escape/new-file",
      "escape/new-dir/file",
      "dangling",
      "dangling/file",
    ]) {
      expect(() => assertWithinWorkspace(root, target)).toThrow(WorkspaceEscapeError);
    }
  });
});

describe("assertWritableWorkspacePath", () => {
  let root: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-git-")));
    mkdirSync(path.join(root, ".git/hooks"), { recursive: true });
    mkdirSync(path.join(root, "linked/gitdata"), { recursive: true });
    symlinkSync(path.join(root, ".git"), path.join(root, "alias"));
    symlinkSync(path.join(root, "linked/gitdata"), path.join(root, "linked/.git"));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("rejects .git components, including through symlinks", () => {
    for (const target of [
      ".git",
      ".git/config",
      ".GIT/config",
      "nested/.git/hooks/pre-commit",
      "alias/hooks/pre-commit",
      "linked/.git/config",
      path.join(root, ".git/config"),
    ]) {
      expect(() => assertWritableWorkspacePath(root, target)).toThrow(ProtectedPathError);
    }
    expect(() => assertWritableWorkspacePath(path.join(root, "linked"), "gitdata/config")).toThrow(
      ProtectedPathError,
    );
  });

  test("allows similar names and leaves reads unaffected", () => {
    for (const target of [".gitignore", ".github/ci.yml", "a.git/x", ".git/../a.ts"]) {
      expect(assertWritableWorkspacePath(root, target)).toBe(path.join(root, target));
    }
    expect(assertWithinWorkspace(root, ".git/config")).toBe(path.join(root, ".git/config"));
    expect(() => assertWritableWorkspacePath(root, "../x")).toThrow(WorkspaceEscapeError);
  });
});

test("sanitizeShellEnv strips provider keys without mutating the input", () => {
  const env = {
    PATH: "/bin",
    ANTHROPIC_API_KEY: "1",
    GEMINI_API_KEY: "2",
    GOOGLE_API_KEY: "3",
    OPENAI_API_KEY: "4",
    OPENROUTER_API_KEY: "5",
  };
  expect(sanitizeShellEnv(env)).toEqual({ PATH: "/bin" });
  expect(env.OPENAI_API_KEY).toBe("4");
});

test("sanitizeShellEnv strips provider settings and token-like names", () => {
  const secrets = [
    "ANTHROPIC_BASE_URL",
    "OPENAI_ORG_ID",
    "GEMINI_PROJECT",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "OPENROUTER_REFERER",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "MISTRAL_API_KEY",
    "STRIPE_SECRET_KEY",
    "NPM_TOKEN",
    "npm_config_api_token",
  ];
  const kept = { HOME: "/h", GITHUB_ACTIONS: "1", TOKENIZERS_PARALLELISM: "0", MY_AWS_NOTE: "n" };
  const env = { ...kept, ...Object.fromEntries(secrets.map((name) => [name, "secret"])) };
  expect(sanitizeShellEnv(env)).toEqual(kept);
});
