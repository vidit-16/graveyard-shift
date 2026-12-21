import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../scripts/deny-permission.js', import.meta.url));

export function permissionHooks() {
  // An args array selects direct execution, without any platform shell or quoting.
  return { hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: process.execPath, args: [hook] }] }] } };
}

type Refusal = { tool: string; path?: string };
const fileTools = new Set(['glob', 'list_dir', 'grep', 'read_slice', 'tree_view']);

function relativePath(path: string, redact: (text: string) => string) {
  const text = path.trim();
  const quote = text[0];
  const clean = text.length >= 2 && (quote === '"' || quote === "'") && text.endsWith(quote) ? text.slice(1, -1) : text;
  if (!clean || clean.length > 200 || /^[~/]/.test(clean) || !/^[\w@./*?{}+ -]+$/.test(clean) ||
      clean.split('/').some((part) => /(?:^(?:\.env|\.git|\.ssh|\.aws)|credential|secret|token|password|private[-_]key)/i.test(part)) || redact(clean) !== clean) return undefined;
  return clean;
}

export function parseRefusals(stderr: string, redact: (text: string) => string): { denied: Refusal[]; stop?: Refusal; failOnAsk: boolean } {
  const denied = new Map<string, Refusal>();
  let stop: Refusal | undefined;
  let failOnAsk = false;
  for (const raw of stderr.split(/\r\n?|\n/)) {
    const line = raw.trim();
    const soft = line.startsWith('tool:');
    if (!soft && !line.startsWith('permission:')) continue;
    const fields = line.slice(line.indexOf(':') + 1).split(',', 3).map((field) => field.trim());
    const [tool, first, second] = fields;
    if (!tool || !/^[\w.-]{1,48}$/.test(tool) || redact(tool) !== tool) continue;
    const isDenial = (field?: string) => soft ? field?.startsWith('denied:') : field === 'denied' || field?.startsWith('denied:') || field?.startsWith('denied under ');
    if (!isDenial(first) && !isDenial(second)) continue;
    const path = fileTools.has(tool) && isDenial(second) && first ? relativePath(first, redact) : undefined;
    const refusal = { tool, ...(path ? { path } : {}) };
    if (soft) denied.set(refusalLabel(refusal), refusal);
    else {
      stop = refusal;
      failOnAsk ||= [first, second].some((field) => field?.startsWith('denied under fail-on-ask:'));
    }
  }
  return { denied: [...denied.values()], ...(stop ? { stop } : {}), failOnAsk };
}

export const refusalLabel = ({ tool, path }: Refusal) => path ? `${tool} ${path}` : tool;

export function refusalMessage(refusal: Refusal, continued: boolean) {
  const action = refusal.tool === 'glob' || refusal.tool === 'grep' ? 'a search' : 'an access request';
  return `refused ${action} outside its folder (${refusalLabel(refusal)}); ${continued ? 'the call went on' : 'the call did not complete'}`;
}

export const retryMessage = (reason: string) => `Reminder: ${reason}. Do not repeat the refused request. Answer from the files you already have in this folder.`;
