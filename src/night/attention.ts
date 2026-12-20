import type { ModelCall } from './limits.js';

export type RemoteAccount = 'GitHub' | 'SonarQube';
export type ReviewWork = { key: string; kind: 'test' | 'claim' };
type Fix = { service: 'Claude' | 'ChatGPT' | RemoteAccount; title: string; action: string; state: string };

// Match known, sanitized diagnostics, not broad words like "unavailable" or a bare HTTP 403.
export function humanFix(message: string): Fix | undefined {
  const reason = message.replace(/[’‘]/g, "'").replaceAll('`', '').trim();
  if (/^(?:error:\s*)?No ChatGPT sign-in\b/i.test(reason)) {
    return { service: 'ChatGPT', title: 'Sign in to ChatGPT', action: 'run tirion auth login chatgpt', state: 'Signed out' };
  }
  const claude = { service: 'Claude', title: 'Sign in to Claude', action: 'run claude auth login' } as const;
  if (/^Claude Code isn't signed in(?:\s*[·.]|$)/i.test(reason)) return { ...claude, state: 'Signed out' };
  if (/^Claude Code's sign-in has expired\b/i.test(reason)) return { ...claude, state: 'Sign-in expired' };
  if (/^(?:This Claude plan is unavailable|(?:This |The )?Claude plan (?:refused|is not available (?:to|for)) (?:this|your|the) account)\b/i.test(reason)) {
    return { ...claude, state: 'Plan unavailable for this account' };
  }
  const service = /\b(GitHub|SonarQube) returned HTTP (?:401|403)\. Check the token and its permissions\./.exec(reason)?.[1];
  if (service === 'SonarQube') return { service: 'SonarQube', title: 'Fix SonarQube access', action: 'check the SonarQube token and its permissions', state: 'Token refused' };
  if (service === 'GitHub' || /\bRemote Git [\w-]+ was refused(?: \(HTTP (?:401|403)\))?\. Check repository access and token permissions\.|\bGS_GITHUB_TOKEN must belong to the owner of the fork\./.test(reason)) {
    return { service: 'GitHub', title: 'Fix GitHub access', action: 'check the GitHub token and repository permissions', state: 'Token refused' };
  }
}

export type AccountSignal = { account: string; scope: string; time: number; fix: Fix | null; review?: ReviewWork; writer?: boolean };
export type AccountIssue = Fix & { account: string; start: number; end: number | null; reviews: ReviewWork[]; writer: boolean };

export function modelAttention(call: ModelCall): AccountSignal | undefined {
  const { profile, started, elapsed, reason, status, review } = call;
  const fix = (status === 'provider' || status === 'failed') && reason ? humanFix(reason) : undefined;
  if (!fix && status !== 'completed') return;
  return { account: profile.toLowerCase(), scope: 'model', time: started + elapsed, fix: fix ?? null,
    ...(review ? { review } : {}), ...(call.role === 'writer' ? { writer: true } : {}) };
}

export function remoteAttention(service: RemoteAccount, scope: string, time: number, reason?: string): AccountSignal | undefined {
  const fix = reason === undefined ? null : humanFix(reason);
  if (fix === undefined || (fix && fix.service !== service)) return;
  return { account: service, scope, time, fix };
}

export function accountTracker(rows: readonly { status: string; stepId: string; result?: unknown }[], extra: AccountSignal[] = []) {
  const active = new Map<string, { issue: AccountIssue; scopes: Set<string> }>();
  const issues: AccountIssue[] = [];
  function observe({ account, scope, time, fix, review, writer }: AccountSignal) {
    const current = active.get(account);
    if (!fix) {
      if (current?.scopes.delete(scope) && !current.scopes.size) {
        current.issue.end = time;
        active.delete(account);
      }
      return;
    }
    const issue = current?.issue ?? { ...fix, account, start: time, end: null, reviews: [], writer: false };
    if (!current) {
      issues.push(issue);
      active.set(account, { issue, scopes: new Set([scope]) });
    } else current.scopes.add(scope);
    if (review && !issue.reviews.some(({ key }) => key === review.key)) issue.reviews.push(review);
    issue.writer ||= Boolean(writer);
    return current ? undefined : issue;
  }
  const signals = rows.flatMap(({ stepId, status, result }) => {
    if (status !== 'succeeded') return [];
    if (stepId.startsWith(remoteAttentionMarker)) return [result as AccountSignal];
    const signal = stepId.startsWith('call:') ? modelAttention(result as ModelCall) : undefined;
    return signal ? [signal] : [];
  });
  for (const signal of signals.concat(extra).sort((a, b) => a.time - b.time)) observe(signal);
  return { issues, observe };
}

export const remoteAttentionMarker = 'ship-access:';
