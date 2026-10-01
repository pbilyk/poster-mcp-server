/**
 * TypeSafe's Jev model (System One API) as a tool ranker: one `choice` question over the enabled
 * catalog, answered with a calibrated probability per tool. Called through AI Gateway's
 * TypeSafe-compatible API, which keeps TypeSafe's request/response shapes
 * (https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe): `criteria` is an option -> rubric
 * map, the answer carries `probabilities`.
 */

const ENDPOINT = 'https://ai-gateway.vercel.sh/typesafe/v1/systemone';
const TIMEOUT_MS = 10_000;
const MAX_RETRY_WAIT_MS = 2_000;

/** The API's limit on options in one choice question. */
export const MAX_JEV_OPTIONS = 255;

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

interface SystemOneResponse {
  answers?: { tool?: { probabilities?: Record<string, number> } };
}

/**
 * Probability per option name that it is the tool `state` asks for. `options` maps tool name ->
 * one-line rubric, at most MAX_JEV_OPTIONS. Throws on any failure, including the timeout.
 */
export async function rankWithJev(
  state: string,
  options: Record<string, string>,
  apiKey: string,
  model: string,
): Promise<Record<string, number>> {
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
            instructions: 'Which Poster POS tool does this request need?',
            criteria: options,
          },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  let response = await request();
  // Burst limits (429), "overloaded" (529) and other 5xx usually clear after one short wait. The
  // gateway also answers 429 for "No access to this model" -- an account that can't use Jev at
  // all -- and retrying that only doubles the wasted round-trip before the ranker fallback.
  const retryable =
    response.status >= 500 ||
    (response.status === 429 && !/no access|quota/i.test(await response.clone().text()));
  if (retryable) {
    const ms = Number(response.headers.get('retry-after-ms') ?? NaN);
    const seconds = Number(response.headers.get('Retry-After') ?? NaN);
    const hinted = Number.isFinite(ms) ? ms : Number.isFinite(seconds) ? seconds * 1000 : 1000;
    await new Promise((resolve) => setTimeout(resolve, Math.min(hinted, MAX_RETRY_WAIT_MS)));
    response = await request();
  }
  if (!response.ok) {
    // The gateway's request id is what support asks for.
    const id = response.headers.get('x-typesafe-request-id');
    throw new Error(
      `Jev HTTP ${response.status}: ${await errorMessage(response)}${id ? ` (request ${id})` : ''}`,
    );
  }

  const probabilities = ((await response.json()) as SystemOneResponse).answers?.tool?.probabilities;
  if (!probabilities) throw new Error('Jev answer malformed');
  return probabilities;
}
