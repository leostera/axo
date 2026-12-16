/**
 * Worker fixture subclassing AxoClientDO, AxoHostDO, and AxoSessionDO to trigger
 * alarms and inject deterministic RPC delays under real Miniflare.
 */
import { AxoClientDO as ReleaseClientDO } from "../../src/client-do";
import { AxoHostDO as ReleaseHostDO } from "../../src/host-do";
import { AxoSessionDO as ReleaseSessionDO, type ReadRequest, type ReadResult, type SessionBinding } from "../../src/session-store";

export * from "../../src/index";
export { default } from "../../src/index";

export class AxoClientDO extends ReleaseClientDO {
  async runAlarm(): Promise<void> {
    await this.alarm();
  }
}

export class AxoHostDO extends ReleaseHostDO {
  private delayUnsubscribeMs = 0;

  async injectHostFaults(faults: { delayUnsubscribeMs?: number }): Promise<void> {
    if (faults.delayUnsubscribeMs !== undefined) this.delayUnsubscribeMs = faults.delayUnsubscribeMs;
  }

  override async unsubscribe(clientDO: string): Promise<void> {
    if (this.delayUnsubscribeMs > 0) {
      const ms = this.delayUnsubscribeMs;
      this.delayUnsubscribeMs = 0;
      await new Promise((r) => setTimeout(r, ms));
    }
    return super.unsubscribe(clientDO);
  }
}

export class AxoSessionDO extends ReleaseSessionDO {
  private delayReadReplyMs = 0;

  async injectSessionFaults(faults: { delayReadReplyMs?: number }): Promise<void> {
    if (faults.delayReadReplyMs !== undefined) this.delayReadReplyMs = faults.delayReadReplyMs;
  }

  override async read(binding: SessionBinding, request: ReadRequest): Promise<ReadResult> {
    const result = await super.read(binding, request);
    if (this.delayReadReplyMs > 0) {
      const ms = this.delayReadReplyMs;
      this.delayReadReplyMs = 0;
      await new Promise((r) => setTimeout(r, ms));
    }
    return result;
  }
}
