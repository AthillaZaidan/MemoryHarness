export interface BackgroundNotice {
  source: string;
  title: string;
  text: string;
  isTyped?: boolean;
  isQuiet?: boolean;
  answer?: string;
}

export type Hurry = "message" | "background";

export class NoticeBoard {
  private pending: BackgroundNotice[] = [];
  private readonly listeners = new Set<(notice: BackgroundNotice) => void>();
  private readonly hurried = new Set<(reason: Hurry) => void>();

  get isEmpty(): boolean {
    return this.pending.length === 0;
  }

  post(notice: BackgroundNotice): void {
    this.pending.push(notice);
    for (const listener of [...this.listeners]) listener(notice);
  }

  take(): BackgroundNotice[] {
    const { pending } = this;
    this.pending = [];
    return pending;
  }

  onPost(listener: (notice: BackgroundNotice) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  hurry(reason: Hurry): void {
    for (const listener of [...this.hurried]) listener(reason);
  }

  onHurry(listener: (reason: Hurry) => void): () => void {
    this.hurried.add(listener);
    return () => void this.hurried.delete(listener);
  }
}

export function describeNotice({ source, text, isTyped }: BackgroundNotice): string {
  if (isTyped) return `Message from the user:\n${text}`;
  return `[Harness update about ${source}; the user did not type this]\n${text}`;
}
