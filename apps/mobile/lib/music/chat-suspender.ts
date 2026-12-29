// Second interface (brief 042 §5): pause the chat engine before a song and restore it afterwards.
// Bestagon's thread provides the real implementation; tests and the current UI use FakeChatEngineSuspender.

export interface MusicSuspendReason {
  jobId: string;
  device: "npu" | "auto" | "cpu";
}

export interface ChatSuspendToken {
  readonly id: string;
  readonly suspendedAt: number;
  readonly hadLoadedModel: boolean;
}

export interface ChatEngineSuspender {
  readonly isFake: boolean;
  suspend(reason: MusicSuspendReason): Promise<ChatSuspendToken>;
  restore(token: ChatSuspendToken): Promise<void>;
}

export interface FakeSuspenderOptions {
  hadLoadedModel?: boolean;
  failSuspendWith?: Error | null;
  failRestoreWith?: Error | null;
}

/** In-memory fake that records the exact suspend/restore order for tests and unbridged UI. */
export class FakeChatEngineSuspender implements ChatEngineSuspender {
  readonly isFake = true;
  readonly events: string[] = [];
  private nextId = 1;
  private suspendedToken: ChatSuspendToken | null = null;
  private readonly options: FakeSuspenderOptions;

  constructor(options: FakeSuspenderOptions = {}) {
    this.options = options;
  }

  get isSuspended(): boolean {
    return this.suspendedToken !== null;
  }

  async suspend(reason: MusicSuspendReason): Promise<ChatSuspendToken> {
    this.events.push(`suspend:${reason.jobId}`);
    if (this.options.failSuspendWith) {
      throw this.options.failSuspendWith;
    }
    const token: ChatSuspendToken = {
      id: `fake-suspend-${this.nextId++}`,
      suspendedAt: Date.now(),
      hadLoadedModel: this.options.hadLoadedModel ?? false,
    };
    this.suspendedToken = token;
    return token;
  }

  async restore(token: ChatSuspendToken): Promise<void> {
    this.events.push(`restore:${token.id}`);
    if (this.options.failRestoreWith) {
      throw this.options.failRestoreWith;
    }
    if (this.suspendedToken?.id === token.id) {
      this.suspendedToken = null;
    }
  }
}
