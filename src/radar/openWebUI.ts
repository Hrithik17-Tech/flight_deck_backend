import type { OpenWebUIConfig } from '../config.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from './upstream.js';

/**
 * TLE's Open WebUI, where the Radar agents run. The API key stays on the server; the app gets
 * only the agent's reply text, never anything else Open WebUI sends.
 */

export interface OpenWebUIClient {
  /** Ids of the models Open WebUI has. Cached for a minute. */
  listModels(): Promise<readonly string[]>;
  /** One question to one agent; its reply text. */
  chat(model: string, prompt: string): Promise<string>;
}

const CHAT_TIMEOUT_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;
const MODELS_TTL_MS = 60_000;
const MAX_REPLY_BYTES = 512_000;

const parse = (s: string | null): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/**
 * Open WebUI says "Model not found" both when the agent is missing and when the AI model behind it is gone
 * (switched off, or no longer allowed for this key). It still lists the agent in the second case.
 */
class AgentNotFound extends UpstreamError {}

const NOT_FOUND = {
  agent: 'This agent is not in Open WebUI yet. Run npm run agents:sync on the server.',
  model: 'This agent is in Open WebUI, but the AI model it runs on is not available. Ask an Open WebUI admin to switch the model back on, or pick another in radarAgents.json and run npm run agents:sync.',
  unknown: 'Open WebUI could not find this agent or the AI model it runs on. Run npm run agents:check on the server.',
} as const;

function failure(status: number, body: unknown): UpstreamError {
  if (status === 401 || status === 403) return new UpstreamError('openwebui', 'Open WebUI refused FlightDeck’s key. Check OPENWEBUI_API_KEY on the server.', status);
  const detail = typeof body === 'object' && body !== null ? (body as { detail?: unknown }).detail : undefined;
  if (status === 404 || (typeof detail === 'string' && /not found/i.test(detail))) {
    return new AgentNotFound('openwebui', NOT_FOUND.unknown, status);
  }
  return new UpstreamError('openwebui', `Open WebUI answered with an error (HTTP ${status}).`, status);
}

export function createOpenWebUIClient(cfg: OpenWebUIConfig, fetchImpl: Fetch = fetch, now: () => number = Date.now): OpenWebUIClient {
  const auth = { Authorization: `Bearer ${cfg.key}` };
  let cache: { at: number; ids: readonly string[] } | undefined;

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${cfg.base}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new UpstreamError('openwebui', isTimeout(e) ? 'Open WebUI took too long to answer.' : 'Open WebUI could not be reached.');
    }
    const body = parse(await readCapped(res, MAX_REPLY_BYTES));
    if (!res.ok) throw failure(res.status, body);
    return body;
  }

  async function fetchModels(): Promise<readonly string[]> {
    const body = await call('/api/models', { headers: auth }, MODELS_TIMEOUT_MS);
    const data = typeof body === 'object' && body !== null ? (body as { data?: unknown }).data : undefined;
    const ids = Array.isArray(data) ? data.map((m) => (m as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string') : [];
    cache = { at: now(), ids };
    return ids;
  }

  const listModels = async (): Promise<readonly string[]> => (cache && now() - cache.at < MODELS_TTL_MS ? cache.ids : fetchModels());

  /** Which of the two "not found" cases it is, from a fresh list: agents:sync may have run since the cached one. The general wording when the list does not answer either. */
  async function explainNotFound(agent: string, e: AgentNotFound): Promise<UpstreamError> {
    try {
      const listed = (await fetchModels()).includes(agent);
      return new UpstreamError('openwebui', listed ? NOT_FOUND.model : NOT_FOUND.agent, e.status);
    } catch {
      return e;
    }
  }

  return {
    listModels,
    async chat(model, prompt) {
      const body = await call(
        '/api/chat/completions',
        {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: prompt }] }),
        },
        CHAT_TIMEOUT_MS,
      ).catch(async (e: unknown) => {
        throw e instanceof AgentNotFound ? await explainNotFound(model, e) : e;
      });
      const content = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) throw new UpstreamError('openwebui', 'Open WebUI answered, but not with a chat reply.');
      return content;
    },
  };
}
