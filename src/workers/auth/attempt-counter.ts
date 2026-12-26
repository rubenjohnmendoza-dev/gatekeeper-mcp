import { DurableObject } from "cloudflare:workers";

export const MAX_CODE_ATTEMPTS = 10;
export const ATTEMPT_WINDOW_MS = 60 * 1000;

interface Window {
  readonly startedAt: number;
  readonly count: number;
}

/**
 * Counts access code attempts for one address, exactly. There is one object per address
 * worldwide and it handles one call at a time, so no guess is missed or counted late.
 *
 * The rate limiting binding used for floods counts approximately, and separately in each
 * Cloudflare location. See docs/adr/0004-demo-access-and-rate-limits.md.
 */
export class AttemptCounter extends DurableObject {
  /** Counts one attempt. Returns 0 if it is allowed, or the seconds to wait. */
  async attempt(): Promise<number> {
    const now = Date.now();
    const saved = this.ctx.storage.kv.get<Window>("window");
    const current =
      saved && now < saved.startedAt + ATTEMPT_WINDOW_MS ? saved : { startedAt: now, count: 0 };
    const endsAt = current.startedAt + ATTEMPT_WINDOW_MS;
    if (current.count >= MAX_CODE_ATTEMPTS) return Math.ceil((endsAt - now) / 1000);

    this.ctx.storage.kv.put("window", { ...current, count: current.count + 1 });
    if (current.count === 0) await this.ctx.storage.setAlarm(endsAt);
    return 0;
  }

  /** Addresses are not kept after their window ends. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
