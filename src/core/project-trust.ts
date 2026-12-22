import { projectStatePath, readJson, writePrivateJson } from "./project-grants.js";

export class ProjectTrust {
  private readonly filePath: string;
  private readonly projectRoot: string;

  constructor({ projectRoot, baseDir }: { projectRoot: string; baseDir?: string }) {
    this.projectRoot = projectRoot;
    this.filePath = projectStatePath(projectRoot, "trust.json", baseDir);
  }

  has(fingerprint: string): boolean {
    return this.list().includes(fingerprint);
  }

  add(fingerprints: readonly string[]): void {
    const trusted = [...new Set([...this.list(), ...fingerprints])];
    writePrivateJson(this.filePath, { version: 1, projectRoot: this.projectRoot, trusted });
  }

  private list(): readonly string[] {
    const { trusted } = (readJson(this.filePath) ?? {}) as { trusted?: unknown };
    return Array.isArray(trusted) ? trusted.filter((item) => typeof item === "string") : [];
  }
}
