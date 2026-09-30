/**
 * Live smoke run of `poster_search_tools` with Jev ranking (no Poster calls: search is local).
 * Usage: `npm run smoke:search [-- "питання 1" "питання 2"]` (reads `.env.local`).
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
  'середній чек за вчора',
];

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(`Missing ${missing.join(', ')} (set in .env.local)`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const questions = argv.length > 0 ? argv : DEFAULT_QUESTIONS;
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', 'tsx', 'src/index.ts'],
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...env, POSTER_TOOL_SEARCH: 'true', MCP_TRANSPORT: 'stdio' },
  stderr: 'pipe',
});

const searches: Record<string, unknown>[] = [];
createInterface({ input: transport.stderr as Readable }).on('line', (line) => {
  try {
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (entry['message'] === 'tool_search') searches.push(entry);
  } catch {
    console.error(`[server] ${line}`); // crash traces and other non-JSON output
  }
});

/** stderr and stdout are separate pipes, so the log line can trail the tool result. */
async function nextSearch(index: number): Promise<Record<string, unknown> | undefined> {
  for (let waited = 0; searches.length <= index && waited < 2000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return searches[index];
}

const client = new Client({ name: 'smoke-search', version: '0.0.0' });
await client.connect(transport);

for (const [index, query] of questions.entries()) {
  console.log(`\n=== ${query}`);
  try {
    const result = await client.callTool({ name: 'poster_search_tools', arguments: { query } });
    const text = (result.content as { text?: string }[])[0]?.text ?? '';
    // The hit lines only, not their signatures.
    const hits = text.split('\n').filter((line) => line.startsWith('poster_'));
    console.log(result.isError ? `ERROR: ${text}` : hits.join('\n') || text);
  } catch (error) {
    console.log(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  }
  const s = await nextSearch(index);
  console.log(
    s
      ? `source: ${JSON.stringify(s['source'])}  ms: ${JSON.stringify(s['ms'])}` +
          (s['jevError'] ? `  jevError: ${JSON.stringify(s['jevError'])}` : '')
      : '(no tool_search logged)',
  );
}

await client.close();
