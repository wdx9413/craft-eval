import { createHash } from 'node:crypto';

export const hosts = ['claude', 'codex', 'antigravity'];
export const plugins = ['codebase', 'context', 'datasec', 'slim', 'super-code', 'usage'];
export const groups = [[], ...plugins.map(name => [name]), ['context', 'super-code'],
  ['super-code', 'slim', 'datasec'], ['context', 'codebase', 'usage'], plugins, [...plugins].reverse(),
  ...plugins.map(missing => plugins.filter(name => name !== missing))];

const preToolPlugins = new Set(['datasec', 'slim', 'super-code']);
export const contact = ['fixture', 'example.invalid'].join('@');
const command = 'git log --grep=' + contact;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

// Codex requires allow for this specific masked rewrite. Native approval is not tested here.
export function replayPreToolUse(host: string, group: string[], cwd: string,
  invoke: (plugin: string, input: string) => unknown) {
  const ag = host === 'antigravity';
  const steps = [];
  let current = command;
  for (const plugin of group.filter(name => preToolPlugins.has(name))) {
    const event = ag ? { hookEventName: 'PreToolUse', workspacePaths: [cwd], conversationId: 'fixture',
      toolCall: { name: 'run_command', args: { CommandLine: current } } } : {
      session_id: 'fixture', hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command: current },
    };
    const response = invoke(plugin, JSON.stringify(event)) as {
      decision?: unknown; continue?: boolean; permissionDecision?: unknown; overwrite?: { CommandLine?: string };
      hookSpecificOutput?: { permissionDecision?: unknown; updatedInput?: { command?: string }; hookEventName?: string };
    };
    const specific = response?.hookSpecificOutput;
    const codexRewrite = host === 'codex' && plugin === 'datasec';
    if (!response || typeof response !== 'object' || Array.isArray(response) || response.continue === false
      || response.decision !== undefined || response.permissionDecision !== undefined
      || specific?.permissionDecision !== (codexRewrite ? 'allow' : undefined)
      || (codexRewrite && (specific?.hookEventName !== 'PreToolUse'
        || Object.keys(specific.updatedInput ?? {}).join() !== 'command'))
      || (ag ? specific !== undefined : response.overwrite !== undefined)
      || (specific?.hookEventName !== undefined && specific.hookEventName !== 'PreToolUse')
      || JSON.stringify(response).includes(contact)) throw new Error(`Invalid ${host}/${plugin} PreToolUse response`);
    const rewrite = ag ? response.overwrite?.CommandLine : specific?.updatedInput?.command;
    const redactor = plugin === 'datasec';
    if (redactor ? typeof rewrite !== 'string' || !/^git log --grep=f\*+@example\.invalid$/u.test(rewrite)
      : response.overwrite !== undefined || specific?.updatedInput !== undefined) {
      throw new Error(`Unexpected ${host}/${plugin} PreToolUse rewrite`);
    }
    const input = digest(current);
    current = rewrite ?? current;
    steps.push({ plugin, input, output: digest(current), shape: redactor ? (ag ? 'overwrite' : 'updatedInput') : 'pass' });
  }
  return { steps, blocked: false, redacted: current !== command, finalCommandDigest: digest(current) };
}
