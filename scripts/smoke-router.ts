/**
 * Live smoke run of router mode against real Poster and AI Gateway keys.
 * Usage: `npm run smoke:router [-- "питання 1" "питання 2"]` (reads `.env.local`).
 */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REQUIRED = ['POSTER_API_TOKEN', 'AI_GATEWAY_API_KEY'] as const;
const DEFAULT_QUESTIONS = [
  'Яка була виручка вчора?',
  'Які товари найкраще продавалися цього тижня?',
  'Скільки залишилося молока на складі?',
  'Скільки чеків було сьогодні?',
  'Які категорії є в меню?',
];

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(`Missing ${missing.join(', ')} (set in .env.local)`);
  process.exit(1);
}

const questions = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_QUESTIONS;
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', 'tsx', 'src/index.ts'],
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...env, POSTER_ROUTER: 'true', MCP_TRANSPORT: 'stdio' },
  stderr: 'pipe',
});

const decisions: Record<string, unknown>[] = [];
createInterface({ input: transport.stderr as Readable }).on('line', (line) => {
  try {
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (entry['message'] === 'route_decision') decisions.push(entry);
  } catch {
    console.error(`[server] ${line}`); // crash traces and other non-JSON output
  }
});

/** stderr and stdout are separate pipes, so the audit line can trail the tool result. */
async function nextDecision(index: number): Promise<Record<string, unknown> | undefined> {
  for (let waited = 0; decisions.length <= index && waited < 2000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return decisions[index];
}

const client = new Client({ name: 'smoke-router', version: '0.0.0' });
await client.connect(transport);

for (const [index, question] of questions.entries()) {
  console.log(`\n=== ${question}`);
  try {
    const result = await client.callTool(
      { name: 'poster_ask', arguments: { question } },
      undefined,
      { timeout: 120_000 },
    );
    const content = result.content as { type: string; text?: string }[];
    const text = content.map((part) => part.text ?? `[${part.type}]`).join('\n');
    console.log(result.isError ? `ERROR: ${text}` : text);
  } catch (error) {
    console.log(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  }
  const d = await nextDecision(index);
  if (!d) {
    console.log('(no route_decision logged)');
    continue;
  }
  const { tool, args, gate, confidence, error, jevError, narrowed } = d;
  console.log(
    `route: ${JSON.stringify({ tool, args, gate, confidence, error, jevError, narrowed })}`,
  );
  console.log(`  jevTop3: ${JSON.stringify(d['jevTop3'] ?? null)}`);
  console.log(`  ms: ${JSON.stringify(d['ms'])}  llmUsage: ${JSON.stringify(d['llmUsage'])}`);
}

await client.close();
