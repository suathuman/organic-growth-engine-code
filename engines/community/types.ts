export const CLASSES = ['purchase_intent', 'product_question', 'price_question', 'shipping_question', 'availability', 'complaint', 'legitimate_criticism', 'praise', 'spam',
  'scam_phishing', 'harassment', 'safety_concern', 'medical_legal_sensitive', 'competitor_mention', 'off_topic'] as const;
export type CommentClass = (typeof CLASSES)[number];
export type Platform = 'instagram' | 'facebook' | 'tiktok' | 'youtube';
export const PLATFORMS: readonly Platform[] = ['instagram', 'facebook', 'tiktok', 'youtube'];
export type Action = 'reply' | 'private_reply' | 'escalate' | 'hide' | 'leave';

/** Provider-neutral event as produced by the integrations (webhook or poll). Nothing here is trusted. */
export interface RawCommunityEvent {
  platform: Platform; accountRef: string; providerEventId: string; postRef: string | null; parentRef: string | null; threadRef?: string | null;
  authorId: string | null; text: string; eventAt: Date | null; source: 'webhook' | 'poll'; removed?: boolean; fromSelf?: boolean;
  /** IG Live comment (`live_comments` webhook): a private reply is only possible during the broadcast (fail closed when unknown) */ surface?: 'feed' | 'live';
}
