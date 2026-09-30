/**
 * TypeSafe's Jev model (System One API): one call answers "which read tool?" as a `choice` over
 * the enabled catalog and "is this a write?" as a `noul` yes/no, each with calibrated
 * probabilities. Called through AI Gateway's TypeSafe-compatible API, which keeps TypeSafe's
 * request/response shapes (https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe): choice
 * `criteria` is an option -> rubric map; answers carry `probabilities` + `confidence`, a noul
 * answer its `noul`.
 */

const ENDPOINT = 'https://ai-gateway.vercel.sh/typesafe/v1/systemone';
const TIMEOUT_MS = 10_000;
const MAX_RETRY_WAIT_MS = 2_000;

/** The gateway's own reason for a refusal (`{error: {message}}`), else the raw body, cut short. */
async function errorMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    message = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? body;
  } catch {
    // not JSON: keep the raw body
  }
  return message.slice(0, 200);
}

export interface JevRoute {
  /** Best three tool names with their probabilities, most likely first. */
  top: { tool: string; p: number }[];
  /** Jev's calibrated confidence in its top choice. */
  confidence: number;
  /** Probability that the question asks to change data rather than read it. */
  isWrite: number;
}

interface SystemOneResponse {
  answers?: {
    tool?: { probabilities?: Record<string, number>; confidence?: number };
    is_write?: { noul?: number };
  };
}

/**
 * `options` maps tool name -> one-line rubric; at most 255 per the API. `instructions` phrase the
 * tool question (poster_do asks for a write tool). Throws on any failure.
 */
export async function routeWithJev(
  state: string,
  options: Record<string, string>,
  apiKey: string,
  model: string,
  instructions = 'Which Poster POS read tool answers this question?',
): Promise<JevRoute> {
  const request = () =>
    fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        state,
        model,
        questions: {
          tool: {
            type: 'choice',
            instructions,
            criteria: options,
          },
          is_write: {
            type: 'noul',
            instructions:
              'The message asks to create, change or delete data in the POS rather than look it up',
          },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  let response = await request();
  // Back-to-back questions trip the gateway's rate limit; one short wait usually clears it.
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After') ?? NaN);
    const waitMs = Math.min(Number.isFinite(seconds) ? seconds * 1000 : 1000, MAX_RETRY_WAIT_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await request();
  }
  if (!response.ok) throw new Error(`Jev HTTP ${response.status}: ${await errorMessage(response)}`);

  const answers = ((await response.json()) as SystemOneResponse).answers;
  const probabilities = answers?.tool?.probabilities;
  const confidence = answers?.tool?.confidence;
  if (!probabilities || typeof confidence !== 'number') throw new Error('Jev answer malformed');

  return {
    top: Object.entries(probabilities)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([tool, p]) => ({ tool, p })),
    confidence,
    isWrite: answers?.is_write?.noul ?? 0,
  };
}
