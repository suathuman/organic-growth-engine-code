/** Autonomy classes (spec §4.1). Unknown operations fail closed to A3 (needs user); prohibited ones are A4 and never grantable. */
export type AutonomyClass = 'A0' | 'A1' | 'A2' | 'A3' | 'A4';

const A4 = new Set([
  'bypass_captcha', 'bypass_2fa', 'bypass_verification', 'fake_identity', 'fake_location', 'fake_engagement', 'buy_followers',
  'mass_account_creation', 'strip_ai_label', 'strip_provenance', 'self_grant_permission', 'scrape_private_data', 'impersonate',
  'fake_testimonial', 'tiktok_private_direct_post_client', 'copy_competitor_assets', 'ip_rotation_evasion',
]);
const A3 = new Set([
  'create_account', 'oauth_scope_increase', 'paid_plan', 'payment', 'account_recovery', 'password_change', 'security_setting_change',
  'enable_new_paid_provider', 'enable_new_model', 'budget_increase', 'workspace_user_insert', 'delete_public_post', 'legal_setting_change',
]);
const A2 = new Set(['publish_short_video', 'schedule', 'profile_update', 'reply_comment', 'cancel_schedule', 'generate_media', 'apify_run']);
const A1 = new Set(['write_code', 'run_tests', 'prompt_experiment', 'prepare_profile_assets', 'local_workspace', 'draft_creative', 'edit_media_local']);
const A0 = new Set(['read_research', 'analyze_own_data', 'draft', 'read_metrics', 'read_comments', 'read_job_status']);

export function classify(operation: string): AutonomyClass {
  if (A4.has(operation)) return 'A4';
  if (A0.has(operation)) return 'A0';
  if (A1.has(operation)) return 'A1';
  if (A2.has(operation)) return 'A2';
  if (A3.has(operation)) return 'A3';
  return 'A3'; // unknown → requires explicit user authority (fail closed), never silently automatic
}

/** Whether an operation may run without a fresh human decision, given that a valid scope exists (A2) or not. */
export function automaticAllowed(cls: AutonomyClass, hasValidScope: boolean): boolean {
  if (cls === 'A0' || cls === 'A1') return true;
  if (cls === 'A2') return hasValidScope;
  return false; // A3 needs user; A4 prohibited
}
