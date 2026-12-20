/** Provider-neutral community adapter contract. Implementations: integrations/{meta,youtube,tiktok}/community-*.ts. */
import type { Platform, RawCommunityEvent } from './types.js';

export type SendOutcome =
  | { kind: 'ok'; remoteId: string; /** private reply / Send API: the platform-scoped id of the person (IGSID / PSID), when the provider returns it */ recipientRef?: string }
  | { kind: 'not_sent'; code: string; retryable: boolean; retryAfterMs?: number; authFailed?: boolean }   // provably nothing was published
  | { kind: 'rejected'; code: string }                                                                      // provider refused definitively
  | { kind: 'ambiguous'; note: string };                                                                    // effect may have happened (timeout / 5xx / lost response)
export interface PollResult { events: RawCommunityEvent[]; nextCursor: string | null; hasMore: boolean }
export class AdapterError extends Error { constructor(public klass: 'rate_limit' | 'auth' | 'transient' | 'permission' | 'invalid' | 'unknown', msg: string, public retryAfterMs?: number) { super(msg); this.name = 'AdapterError'; } }
export interface OwnReply { id: string; text: string; createdAt: Date | null }

export interface CommunityAdapter {
  readonly platform: Platform;
  readonly capabilities: { readback: boolean; privateReply: boolean; hide: boolean; push: boolean };
  /** posts/videos worth polling right now (most recent first) */
  listScopes(a: { accountRef: string; limit: number }): Promise<string[]>;
  poll(a: { accountRef: string; scopeRef: string; cursor: string | null; limit: number }): Promise<PollResult>;
  reply(a: { accountRef: string; targetId: string; text: string; idempotencyKey: string }): Promise<SendOutcome>;
  privateReply(a: { accountRef: string; commentId: string; text: string; idempotencyKey: string }): Promise<SendOutcome>;
  hide(a: { accountRef: string; commentId: string }): Promise<SendOutcome>;
  /** Send API message to a person inside Meta's 24h window (comment→DM follow-ups, behind community_policies.messaging_enabled). Optional. */
  sendMessage?(a: { accountRef: string; recipientId: string; text: string; idempotencyKey: string }): Promise<SendOutcome>;
  /** replies WE posted under `targetId` (for ambiguous-response reconciliation) */
  readbackOwnReplies(a: { accountRef: string; targetId: string }): Promise<OwnReply[]>;
}
