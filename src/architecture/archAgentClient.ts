import type { ArchAgentConfig } from '../config.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from '../radar/upstream.js';

/**
 * The team's Architecture Agent (a separate app, https://architecture-agent.vercel.app). FlightDeck
 * calls it with its own client key (the agent's ARCH_AGENT_CLIENT_KEY_FLIGHTDECK), which stays on
 * this server. The agent keeps the conversation and the document; FlightDeck only relays turns.
 *
 * A turn (start, answers, a revision) runs the model and can take minutes: the agent's own limit on
 * Vercel is 300 seconds, so FlightDeck waits a little longer than that before giving up.
 */

export interface ArchAgentClient {
  /** Starts a run (POST /api/tdrf/request). Idempotent per request_id: a retry returns the same session. */
  start(body: Readonly<Record<string, unknown>>): Promise<{ sessionId: string }>;
  /** The whole run as the agent keeps it (GET /api/session/{id}). Unchecked: archRules reads it. */
  session(sessionId: string): Promise<unknown>;
  answers(sessionId: string, answers: readonly UpstreamAnswer[]): Promise<void>;
  message(sessionId: string, text: string): Promise<void>;
  approval(sessionId: string, decision: UpstreamApproval): Promise<void>;
}

export interface UpstreamAnswer {
  id: string;
  selected: string[];
  other_text: string | null;
}

export interface UpstreamApproval {
  decision: 'approved' | 'changes_requested' | 'rejected';
  approver: string;
  role: string;
  comment: string;
}

export const TURN_TIMEOUT_MS = 320_000;
const READ_TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 4_000_000;
const MAX_DETAIL = 400;

const parse = (s: string | null): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/** The agent's own reason (FastAPI's `detail`), short and on one line. */
function detailOf(body: unknown): string {
  const d = typeof body === 'object' && body !== null ? (body as { detail?: unknown }).detail : undefined;
  if (typeof d === 'string') return d.replace(/\s+/g, ' ').slice(0, MAX_DETAIL);
  if (typeof d === 'object' && d !== null) {
    const problems = (d as { problems?: unknown }).problems;
    if (Array.isArray(problems)) return problems.filter((p): p is string => typeof p === 'string').join('; ').slice(0, MAX_DETAIL);
  }
  return '';
}

function failure(status: number, body: unknown): UpstreamError {
  const detail = detailOf(body);
  if (status === 401 || status === 403) {
    return new UpstreamError('architecture_agent', 'The Architecture Agent refused FlightDeck’s key. Check ARCH_AGENT_KEY on FlightDeck’s server and ARCH_AGENT_CLIENT_KEY_FLIGHTDECK on the agent.', status);
  }
  if (status === 404) return new UpstreamError('architecture_agent', 'The Architecture Agent no longer has this run.', status);
  if (status === 429) return new UpstreamError('architecture_agent', 'The Architecture Agent’s model is busy (rate limited). Wait a minute and try again.', status);
  if (status === 504) return new UpstreamError('architecture_agent', 'The Architecture Agent took too long on this turn.', status);
  return new UpstreamError('architecture_agent', detail ? `The Architecture Agent said: ${detail}` : `The Architecture Agent answered with an error (HTTP ${status}).`, status);
}

export function createArchAgentClient(cfg: ArchAgentConfig, fetchImpl: Fetch = fetch): ArchAgentClient {
  const headers = { Authorization: `Bearer ${cfg.key}` };

  async function call(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${cfg.base}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new UpstreamError('architecture_agent', isTimeout(e) ? 'The Architecture Agent took too long to answer.' : 'The Architecture Agent could not be reached.');
    }
    const text = await readCapped(res, MAX_REPLY_BYTES);
    if (text === null) throw new UpstreamError('architecture_agent', 'The Architecture Agent sent more than FlightDeck reads.');
    const parsed = parse(text);
    if (!res.ok) throw failure(res.status, parsed);
    return parsed;
  }

  const sid = (id: string): string => encodeURIComponent(id);

  return {
    async start(body) {
      const r = await call('POST', '/api/tdrf/request', body, TURN_TIMEOUT_MS);
      const sessionId = typeof r === 'object' && r !== null ? (r as { session_id?: unknown }).session_id : undefined;
      if (typeof sessionId !== 'string' || !/^[\w-]{1,80}$/.test(sessionId)) throw new UpstreamError('architecture_agent', 'The Architecture Agent did not say which run it started.');
      return { sessionId };
    },
    session: (id) => call('GET', `/api/session/${sid(id)}`, undefined, READ_TIMEOUT_MS),
    async answers(id, answers) {
      await call('POST', `/api/session/${sid(id)}/answers`, { answers }, TURN_TIMEOUT_MS);
    },
    async message(id, text) {
      await call('POST', `/api/session/${sid(id)}/message`, { text }, TURN_TIMEOUT_MS);
    },
    async approval(id, decision) {
      await call('POST', `/api/session/${sid(id)}/approval`, decision, READ_TIMEOUT_MS);
    },
  };
}
