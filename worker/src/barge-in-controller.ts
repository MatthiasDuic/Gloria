export type BargeInPlan = {
  interrupted: boolean;
  clearTelnyxPlayback: boolean;
  openAiEvents: Array<Record<string, unknown>>;
};

export type BargeInGateResult = {
  status: "pending" | "noise" | "speech" | "untracked";
  interrupted: boolean;
};

export class BargeInGate {
  private readonly pendingItems = new Map<string, { active: boolean }>();
  private readonly confirmAfterMs: number;
  private readonly onConfirm: () => boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private anonymousItem = 0;
  private confirmed = false;
  private recognizedSpeech = false;

  constructor(options: { onConfirm: () => boolean; confirmAfterMs?: number }) {
    this.onConfirm = options.onConfirm;
    this.confirmAfterMs = options.confirmAfterMs ?? 180;
  }

  start(itemId?: string): void {
    if (this.pendingItems.size === 0) {
      this.confirmed = false;
      this.recognizedSpeech = false;
    }
    const id = itemId || `barge-in-${++this.anonymousItem}`;
    this.pendingItems.set(id, { active: true });
    this.scheduleConfirmation();
  }

  stop(itemId?: string): void {
    const id = this.resolveItem(itemId, true);
    if (!id) return;
    const item = this.pendingItems.get(id);
    if (item) item.active = false;
    if (![...this.pendingItems.values()].some((pending) => pending.active)) this.clearTimer();
  }

  complete(itemId: string | undefined, meaningfulSpeech: boolean): BargeInGateResult {
    const id = this.resolveItem(itemId, false);
    if (!id) return { status: "untracked", interrupted: false };
    this.pendingItems.delete(id);
    if (meaningfulSpeech) {
      this.recognizedSpeech = true;
      this.confirmInterruption();
    }
    if (this.pendingItems.size > 0) {
      return { status: "pending", interrupted: this.confirmed };
    }

    const result = {
      status: this.recognizedSpeech ? "speech" as const : "noise" as const,
      interrupted: this.confirmed,
    };
    this.reset();
    return result;
  }

  isTentative(): boolean {
    return this.pendingItems.size > 0 && !this.confirmed;
  }

  reset(): void {
    this.clearTimer();
    this.pendingItems.clear();
    this.confirmed = false;
    this.recognizedSpeech = false;
  }

  private resolveItem(itemId: string | undefined, activeOnly: boolean): string | undefined {
    if (itemId) return this.pendingItems.has(itemId) ? itemId : undefined;
    for (const [id, item] of this.pendingItems) {
      if (!activeOnly || item.active) return id;
    }
    return undefined;
  }

  private scheduleConfirmation(): void {
    if (this.timer || this.confirmed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if ([...this.pendingItems.values()].some((item) => item.active)) this.confirmInterruption();
    }, this.confirmAfterMs);
    this.timer.unref?.();
  }

  private confirmInterruption(): void {
    if (this.confirmed) return;
    this.clearTimer();
    this.confirmed = this.onConfirm();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export function planBargeIn(params: {
  responseActive: boolean;
  playbackPending: boolean;
}): BargeInPlan {
  if (!params.responseActive && !params.playbackPending) {
    return { interrupted: false, clearTelnyxPlayback: false, openAiEvents: [] };
  }

  const openAiEvents: Array<Record<string, unknown>> = [];
  if (params.responseActive) openAiEvents.push({ type: "response.cancel" });

  return {
    interrupted: true,
    clearTelnyxPlayback: params.playbackPending,
    openAiEvents,
  };
}