import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { PosterClient } from '../src/posterClient.js';
import { storageTools } from '../src/tools/storage.js';

/**
 * Live-account smoke test, gated on a real POSTER_API_TOKEN being present. Skipped everywhere
 * else (including CI, which has no Poster credentials) -- run locally with
 * `POSTER_API_TOKEN=... npm test -- storageSupplies.integration` to exercise it against the
 * real account.
 */
describe.skipIf(!process.env.POSTER_API_TOKEN)('poster_storage_get_supplies (live)', () => {
  it('returns the last 14 days without error, with resolved names and a valid payment_status', async () => {
    const config: Config = {
      posterApiToken: process.env.POSTER_API_TOKEN!,
      allowWrite: false,
      allowDelete: false,
      auditLog: false,
      requestTimeoutMs: 15_000,
      maxConcurrency: 4,
      toolSearch: false,
      transport: 'stdio',
      httpAuthToken: undefined,
      publicUrl: undefined,
      port: 8080,
      writeConfirm: false,
      confirmTtlMin: 60,
    };
    const client = new PosterClient(config);
    const tool = storageTools.find((t) => t.name === 'poster_storage_get_supplies')!;
    const schema = z.object(tool.inputSchema);

    const dateFrom = toYmd(new Date(Date.now() - 14 * 24 * 60 * 60 * 1000));
    const input = schema.parse({ dateFrom });
    const request = tool.buildRequest(input);
    const raw = await client.call({
      method: tool.posterMethod,
      httpMethod: tool.httpMethod,
      query: request.query,
      body: request.body,
    });
    const result = (await tool.transformResponse!(raw, input, client)) as Array<
      Record<string, unknown>
    >;

    for (const item of result) {
      expect(['paid', 'unpaid', 'unknown']).toContain(item.payment_status);
      expect(typeof item.supplier_name).toBe('string');
      expect(typeof item.storage_name).toBe('string');
    }
  }, 30_000);
});

function toYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}
