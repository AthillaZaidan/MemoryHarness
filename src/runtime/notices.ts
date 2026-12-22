export interface BackgroundNotice {
  source: string;
  title: string;
  text: string;
}

export class NoticeBoard {
  private pending: BackgroundNotice[] = [];
  private readonly listeners = new Set<(notice: BackgroundNotice) => void>();

  get isEmpty(): boolean {
    return this.pending.length === 0;
  }

  post(notice: BackgroundNotice): void {
    this.pending.push(notice);
    for (const listener of this.listeners) listener(notice);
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
}

export function describeNotice({ source, text }: BackgroundNotice): string {
  return `[Harness update about ${source}; the user did not type this]\n${text}`;
}
