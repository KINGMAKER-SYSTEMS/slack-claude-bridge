const DEDUP_TTL_MS = 5 * 60_000;
const DEDUP_MAX = 5000;

/** Match Slack deliveries by message and serialize replies within a thread. */
export class SlackMentions {
  private readonly replying = new Map<string, string>();
  private readonly activeMessages = new Set<string>();
  private readonly recent = new Map<string, number>();

  admit(thread: string, message: string, now = performance.now()) {
    for (const [key, seenAt] of this.recent) {
      if (now - seenAt < DEDUP_TTL_MS) break;
      this.recent.delete(key);
    }

    if (this.activeMessages.has(message) || this.recent.has(message)) {
      return "duplicate";
    }
    if (this.replying.has(thread)) {
      this.remember(message, now);
      return "busy";
    }
    this.replying.set(thread, message);
    this.activeMessages.add(message);
    return "start";
  }

  finish(thread: string, now = performance.now()) {
    const message = this.replying.get(thread);
    if (message === undefined) return;
    this.replying.delete(thread);
    this.activeMessages.delete(message);
    this.remember(message, now);
  }

  private remember(message: string, now: number) {
    this.recent.set(message, now);
    if (this.recent.size > DEDUP_MAX) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
  }
}
