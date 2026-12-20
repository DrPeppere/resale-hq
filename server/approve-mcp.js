// Permission prompt answerer for the receiver's own headless Claude runs (claude -p --permission-prompt-tool).
// Claude Code 2.1.283+ asks before an unattended run opens a Chrome tab, and nobody is there to answer. This tiny MCP
// server answers those prompts: it allows Claude in Chrome tools only and denies everything else, so the run's
// other limits (which files it may read or write) stay exactly as before.
const readline = require('readline');

const ALLOW_PREFIX = 'mcp__claude-in-chrome__';
// Never allowed through a prompt, even though they are Chrome tools: running page scripts is only for runs that list
// javascript_tool in their own --allowedTools (Flyp sync, for its fixed reading scripts), which never reach this.
// switch_browser waits up to 2 minutes for someone to click Connect in Chrome; runs pick with select_browser instead.
const ALWAYS_DENY = new Set([`${ALLOW_PREFIX}shortcuts_execute`, `${ALLOW_PREFIX}javascript_tool`,
  `${ALLOW_PREFIX}switch_browser`]);

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });

const decide = (args = {}) => {
  const tool = String(args.tool_name || '');
  const input = args.input && typeof args.input === 'object' ? args.input : {};
  if (tool.startsWith(ALLOW_PREFIX) && !ALWAYS_DENY.has(tool)) return { behavior: 'allow', updatedInput: input };
  return { behavior: 'deny', message: `${tool} is not allowed in this automated run.` };
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notifications need no answer
  if (msg.method === 'initialize') {
    return reply(msg.id, {
      protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'resale-hq-approver', version: '1.0.0' },
    });
  }
  if (msg.method === 'tools/list') {
    return reply(msg.id, {
      tools: [{
        name: 'approve',
        description: 'Answers permission prompts for the Resale HQ receiver: allows Claude in Chrome tools only.',
        inputSchema: {
          type: 'object',
          properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
          required: ['tool_name'],
        },
      }],
    });
  }
  if (msg.method === 'tools/call') {
    const result = decide(msg.params && msg.params.arguments);
    return reply(msg.id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
  }
  if (msg.method === 'ping') return reply(msg.id, {});
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
});
