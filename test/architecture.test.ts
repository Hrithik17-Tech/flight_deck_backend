import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ArchAgentClient, UpstreamAnswer, UpstreamApproval } from '../src/architecture/archAgentClient.js';
import { checkAnswers, readSession, type ArchRound } from '../src/architecture/archRules.js';
import type { Db } from '../src/db/db.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

const PW = 'correct-horse-battery-staple';

const ROUND_1 = {
  type: 'questions',
  round_title: 'Round 1 - Shape',
  kind: 'interview',
  questions: [
    {
      id: 'B1', header: 'Shape', question: 'Monolith or services?', multi_select: false,
      options: [
        { label: 'Modular monolith (Recommended)', description: 'One deployable', recommended: true },
        { label: 'Microservices', description: 'Many deployables', recommended: false },
      ],
    },
    {
      id: 'E2', header: 'Sign-in', question: 'Which sign-in?', multi_select: true,
      options: [
        { label: 'OTP', description: 'Phone OTP', recommended: true },
        { label: 'SSO', description: 'Google SSO', recommended: false },
      ],
    },
  ],
};

const READBACK = {
  type: 'questions',
  round_title: 'Readback',
  kind: 'readback',
  questions: [{
    id: 'RB', header: 'Readback', question: 'Write the document?', multi_select: false,
    options: [{ label: 'Write it', description: '', recommended: true }, { label: 'Change something', description: '', recommended: false }],
  }],
};

const doc = (v: number) => ({
  filename: 'exam-booking-architecture.md',
  markdown: `# Exam booking\n\n## 1. Context\nVersion ${v}.\n\n## 18. Mandatory standards compliance\n| ID | Status |\n|---|---|\n| SEC-01 | Met |`,
  compliance: { met: 62, exception: 0, total: 62 },
  key_decisions: ['Modular monolith'],
  open_questions: [],
});

/** The agent, played by a small state machine. `hold` keeps the next turn out until released. */
class FakeAgent implements ArchAgentClient {
  starts: Record<string, unknown>[] = [];
  approvals: UpstreamApproval[] = [];
  messages: string[] = [];
  failNextStart = false;
  /** An agent that keeps the last sign-off on the run after writing a new version. */
  keepApprovalOnRevise = false;
  answersSent: (readonly UpstreamAnswer[])[] = [];
  private hold: Promise<void> | null = null;
  private release: (() => void) | null = null;
  private s = {
    session_id: 'sess-1', status: 'in_progress', waiting_for: null as string | null, transcript: [] as Record<string, unknown>[],
    document: null as ReturnType<typeof doc> | null, approval: null as Record<string, unknown> | null, usage: { input: 10, output: 20, cost_usd: 0.05 },
  };

  holdNextTurn(): void {
    this.hold = new Promise((r) => {
      this.release = r;
    });
  }

  letGo(): void {
    this.release?.();
    this.hold = null;
  }

  private async turn(): Promise<void> {
    if (this.hold) await this.hold;
  }

  async start(body: Record<string, unknown>) {
    this.starts.push(body);
    await this.turn();
    if (this.failNextStart) {
      this.failNextStart = false;
      throw new UpstreamError('architecture_agent', 'The Architecture Agent said: No model configured yet.', 503);
    }
    if (this.s.transcript.length === 0) {
      this.s.transcript.push({ type: 'text', text: 'Digest: 300 centres, 50,000 bookings.' }, ROUND_1);
      this.s.status = 'awaiting_input';
      this.s.waiting_for = 'answers';
    }
    return { sessionId: this.s.session_id };
  }

  async session(id: string) {
    if (id !== this.s.session_id) throw new UpstreamError('architecture_agent', 'The Architecture Agent no longer has this run.', 404);
    return structuredClone(this.s);
  }

  async answers(_id: string, answers: readonly UpstreamAnswer[]) {
    this.answersSent.push(answers);
    await this.turn();
    this.s.transcript.push({ type: 'answers', answers });
    const last = [...this.s.transcript].reverse().find((e) => e.type === 'questions');
    if (last?.kind === 'readback') {
      this.s.transcript.push({ type: 'document', filename: doc(1).filename }, { type: 'text', text: 'Written.' });
      this.s.document = doc(1);
      this.s.status = 'completed';
      this.s.waiting_for = null;
    } else {
      this.s.transcript.push(READBACK);
    }
  }

  async message(_id: string, text: string) {
    this.messages.push(text);
    await this.turn();
    this.s.transcript.push({ type: 'user', text }, { type: 'document', filename: doc(2).filename });
    this.s.document = doc(2);
    if (!this.keepApprovalOnRevise) this.s.approval = null;
  }

  async approval(_id: string, d: UpstreamApproval) {
    this.approvals.push(d);
    this.s.approval = { state: d.decision, decided_by: d.approver, role: d.role, comment: d.comment, document_version: this.s.transcript.filter((e) => e.type === 'document').length };
    this.s.transcript.push({ type: 'approval', ...this.s.approval });
  }
}

const BUILD = 'Learners book exam centres. 300 centres, about 50,000 bookings in exam season. Contact ops at ops@tle.example or 9876543210.';

describe('the Architecture Agent on FlightDeck', () => {
  let db: Db;
  let app: FastifyInstance;
  let agent: FakeAgent;
  const tokens: Record<string, string> = {};

  beforeEach(async () => {
    db = await testDb();
    agent = new FakeAgent();
    app = await testApp({ db, archAgent: agent });
    for (const [username, role] of [['kabir', 'developer'], ['farah', 'tech_lead'], ['rajiv', 'head_of_tech'], ['asha', 'requester']] as const) {
      await addUser(db, { username, password: PW, role, displayName: username[0]!.toUpperCase() + username.slice(1) });
      tokens[username] = await login(app, username, PW);
    }
  });

  afterEach(async () => {
    await app.architectureTurns.settle();
    await app.close();
    await db.close();
  });

  const start = (who: string, body: Record<string, unknown> = { title: 'Exam centre booking', requestRef: 'TDRF-1065', build: BUILD }) =>
    call<{ run: { id: string; status: string }; masked: number }>(app, 'POST', '/api/architecture/runs', { token: tokens[who], body });
  const get = (who: string, id: string) => call<{ run: { status: string; decision: string | null; docVersion: number; error?: string }; session: { openRound?: ArchRound; document?: { version: number } } | null; can: Record<string, unknown> }>(app, 'GET', `/api/architecture/runs/${id}`, { token: tokens[who] });
  const answer = (who: string, id: string, answers: unknown) => call(app, 'POST', `/api/architecture/runs/${id}/answers`, { token: tokens[who], body: { answers } });

  async function toDocument(): Promise<string> {
    const r = await start('kabir');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    expect((await answer('kabir', id, [{ id: 'B1', selected: ['Modular monolith (Recommended)'] }, { id: 'E2', selected: ['OTP', 'SSO'] }])).status).toBe(202);
    await app.architectureTurns.settle();
    expect((await answer('kabir', id, [{ id: 'RB', selected: ['Write it'] }])).status).toBe(202);
    await app.architectureTurns.settle();
    return id;
  }

  it('is closed to seats that do not design', async () => {
    expect((await call(app, 'GET', '/api/architecture/runs', { token: tokens.asha })).status).toBe(403);
    expect((await start('asha')).status).toBe(403);
    expect((await call(app, 'GET', '/api/architecture/runs')).status).toBe(401);
  });

  it('starts in the background, without personal details, and comes back with questions', async () => {
    const r = await start('kabir');
    expect(r.status).toBe(202);
    expect(r.body.data?.run.status).toBe('starting');
    expect(r.body.data?.masked).toBe(2);
    await app.architectureTurns.settle();

    const sent = agent.starts[0]!;
    expect(sent.request_id).toBe(`FD-${r.body.data!.run.id}`);
    expect(sent.task_key).toBe('TDRF-1065');
    expect(String(sent.build)).not.toContain('ops@tle.example');
    expect(String(sent.build)).not.toContain('9876543210');

    const g = await get('kabir', r.body.data!.run.id);
    expect(g.body.data?.run.status).toBe('awaiting_input');
    expect(g.body.data?.session?.openRound?.questions.map((q) => q.id)).toEqual(['B1', 'E2']);
    expect(g.body.data?.can.answer).toBe(true);

    const list = await call<{ runs: { id: string; status: string; requestRef: string }[]; configured: boolean }>(app, 'GET', '/api/architecture/runs', { token: tokens.farah });
    expect(list.body.data?.configured).toBe(true);
    expect(list.body.data?.runs[0]).toMatchObject({ status: 'awaiting_input', requestRef: 'TDRF-1065' });
  });

  it('passes on only answers to what the agent asked', async () => {
    const r = await start('kabir');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    expect((await answer('kabir', id, [{ id: 'B1', selected: ['Serverless'] }, { id: 'E2', selected: ['OTP'] }])).status).toBe(400);
    expect((await answer('kabir', id, [{ id: 'B1', selected: ['Modular monolith (Recommended)', 'Microservices'] }, { id: 'E2', selected: ['OTP'] }])).status).toBe(400);
    expect((await answer('kabir', id, [{ id: 'B1', selected: ['Microservices'] }])).status).toBe(400);
    expect((await answer('kabir', id, [{ id: 'B1', selected: [], other: 'Two services: booking and payments' }, { id: 'E2', selected: ['OTP'] }])).status).toBe(202);
    // A rejected set of answers never claims the run, so the good one went through at once.
  });

  it('refuses a second turn while one is out', async () => {
    const r = await start('kabir');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    agent.holdNextTurn();
    expect((await answer('kabir', id, [{ id: 'B1', selected: ['Microservices'] }, { id: 'E2', selected: ['OTP'] }])).status).toBe(202);
    expect((await get('kabir', id)).body.data?.run.status).toBe('working');
    const again = await answer('farah', id, [{ id: 'B1', selected: ['Microservices'] }, { id: 'E2', selected: ['OTP'] }]);
    expect(again.status).toBe(409);
    agent.letGo();
    await app.architectureTurns.settle();
    expect((await get('kabir', id)).body.data?.session?.openRound?.kind).toBe('readback');
  });

  it('writes the document, and only someone else with the H2 key signs it off', async () => {
    const id = await toDocument();
    const g = await get('farah', id);
    expect(g.body.data?.run).toMatchObject({ status: 'completed', docVersion: 1 });
    expect(g.body.data?.can.decide).toBe(true);

    const own = await get('kabir', id);
    expect(own.body.data?.can.decide).toBe(false);
    expect(own.body.data?.can.decideWhy).toMatch(/tech lead/);
    expect((await call(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens.kabir, body: { decision: 'approved', docVersion: 1 } })).status).toBe(403);

    expect((await call(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens.farah, body: { decision: 'approved', docVersion: 1 } })).status).toBe(200);
    expect(agent.approvals[0]).toMatchObject({ decision: 'approved', approver: 'Farah', role: 'tech lead' });
    const list = await call<{ runs: { decision: string }[] }>(app, 'GET', '/api/architecture/runs', { token: tokens.kabir });
    expect(list.body.data?.runs[0]?.decision).toBe('approved');
  });

  it('never lets the person who started a design sign it off', async () => {
    const r = await start('farah');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    await answer('farah', id, [{ id: 'B1', selected: ['Microservices'] }, { id: 'E2', selected: ['OTP'] }]);
    await app.architectureTurns.settle();
    await answer('farah', id, [{ id: 'RB', selected: ['Write it'] }]);
    await app.architectureTurns.settle();
    const d = await call(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens.farah, body: { decision: 'approved', docVersion: 1 } });
    expect(d.status).toBe(403);
    expect(d.body.error?.message).toMatch(/nobody approves their own work/);
  });

  it('sends asked-for changes to the agent, which writes a new version', async () => {
    const id = await toDocument();
    expect((await call(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens.rajiv, body: { decision: 'changes_requested', docVersion: 1 } })).status).toBe(400);
    const d = await call<{ revising: boolean }>(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens.rajiv, body: { decision: 'changes_requested', comment: 'Add a DR plan for exam day.', docVersion: 1 } });
    expect(d.body.data?.revising).toBe(true);
    await app.architectureTurns.settle();
    expect(agent.messages[0]).toContain('Add a DR plan for exam day.');
    const g = await get('farah', id);
    expect(g.body.data?.session?.document?.version).toBe(2);
    expect(g.body.data?.run.decision).toBeNull();
  });

  it('shows a failed start and retries it under the same key', async () => {
    agent.failNextStart = true;
    const r = await start('kabir');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    const failed = await get('kabir', id);
    expect(failed.body.data?.run.status).toBe('failed');
    expect(failed.body.data?.run.error).toMatch(/No model configured/);
    expect(failed.body.data?.can.retry).toBe(true);

    expect((await call(app, 'POST', `/api/architecture/runs/${id}/retry`, { token: tokens.kabir })).status).toBe(202);
    await app.architectureTurns.settle();
    expect(agent.starts[1]?.request_id).toBe(agent.starts[0]?.request_id);
    expect((await get('kabir', id)).body.data?.run.status).toBe('awaiting_input');
  });

  const decide = (who: string, id: string, body: Record<string, unknown>) =>
    call<{ decision: string; revising: boolean }>(app, 'POST', `/api/architecture/runs/${id}/decision`, { token: tokens[who], body });
  const revise = (who: string, id: string, text: string) => call(app, 'POST', `/api/architecture/runs/${id}/revise`, { token: tokens[who], body: { text } });
  /** Moves the run's claim back in time, as if its turn had gone out that long ago. */
  const backdate = (id: string, minutes: number) =>
    db.query(`UPDATE architecture_runs SET busy_since = now() - make_interval(mins => $2) WHERE id = $1`, [id, minutes]);

  it('refuses a decision on a version the tech lead has not read', async () => {
    const id = await toDocument();
    expect((await get('farah', id)).body.data?.run.docVersion).toBe(1); // Farah opens v1
    expect((await revise('kabir', id, 'Add a DR plan for exam day.')).status).toBe(202);
    await app.architectureTurns.settle(); // the agent writes v2 meanwhile

    const stale = await decide('farah', id, { decision: 'approved', docVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.message).toMatch(/version 2/);
    expect(agent.approvals).toHaveLength(0);
    expect((await decide('farah', id, { decision: 'approved' })).status).toBe(400); // the version is required

    expect((await decide('farah', id, { decision: 'approved', docVersion: 2 })).status).toBe(200);
    expect(agent.approvals).toHaveLength(1);
  });

  it('never shows a sign-off on a version it was not given on', async () => {
    const id = await toDocument();
    expect((await decide('farah', id, { decision: 'approved', docVersion: 1 })).status).toBe(200);
    agent.keepApprovalOnRevise = true; // the agent still reports the v1 sign-off after writing v2
    await revise('kabir', id, 'Add a DR plan for exam day.');
    await app.architectureTurns.settle();

    const g = await get('farah', id);
    expect(g.body.data?.session?.document?.version).toBe(2);
    expect((g.body.data?.session as { approval?: unknown }).approval).toBeUndefined();
    expect(g.body.data?.run.decision).toBeNull();
    expect(g.body.data?.can.decide).toBe(true);
    const list = await call<{ runs: { decision: string | null }[] }>(app, 'GET', '/api/architecture/runs', { token: tokens.farah });
    expect(list.body.data?.runs[0]?.decision).toBeNull();
  });

  it('marks a start that never came back as failed after 7 minutes, so it can be tried again', async () => {
    agent.holdNextTurn();
    const id = (await start('kabir')).body.data!.run.id;
    // The server restarts: a new process, with nothing in flight, finds the run claimed long ago.
    const restarted = await testApp({ db, archAgent: agent });
    await backdate(id, 6);
    expect((await call<{ run: { status: string } }>(restarted, 'GET', `/api/architecture/runs/${id}`, { token: tokens.kabir })).body.data?.run.status).toBe('starting');
    await backdate(id, 8);
    const g = await call<{ run: { status: string; error?: string }; can: { retry: boolean } }>(restarted, 'GET', `/api/architecture/runs/${id}`, { token: tokens.kabir });
    expect(g.body.data?.run.status).toBe('failed');
    expect(g.body.data?.run.error).toMatch(/7 minutes/);
    expect(g.body.data?.can.retry).toBe(true);
    const list = await call<{ runs: { id: string; status: string }[] }>(restarted, 'GET', '/api/architecture/runs', { token: tokens.kabir });
    expect(list.body.data?.runs.find((r) => r.id === id)?.status).toBe('failed');
    agent.letGo();
    await app.architectureTurns.settle();
    await restarted.close();
  });

  it('marks a later turn that never came back as failed too, and follows the agent once it lands', async () => {
    const id = (await start('kabir')).body.data!.run.id;
    await app.architectureTurns.settle();
    agent.holdNextTurn();
    await answer('kabir', id, [{ id: 'B1', selected: ['Microservices'] }, { id: 'E2', selected: ['OTP'] }]);
    const restarted = await testApp({ db, archAgent: agent });
    await backdate(id, 8);
    const list = await call<{ runs: { id: string; status: string }[] }>(restarted, 'GET', '/api/architecture/runs', { token: tokens.kabir });
    expect(list.body.data?.runs.find((r) => r.id === id)?.status).toBe('failed');
    agent.letGo();
    await app.architectureTurns.settle();
    // The turn did land at the agent after all: the run follows the agent again.
    const g = await call<{ run: { status: string } }>(restarted, 'GET', `/api/architecture/runs/${id}`, { token: tokens.kabir });
    expect(g.body.data?.run.status).toBe('awaiting_input');
    await restarted.close();
  });

  it('keeps personal details out of own answers and sign-off comments', async () => {
    const r = await start('kabir');
    const id = r.body.data!.run.id;
    await app.architectureTurns.settle();
    expect((await answer('kabir', id, [{ id: 'B1', selected: [], other: 'Ask Priya at priya@tle.example or 9876543210' }, { id: 'E2', selected: ['OTP'] }])).status).toBe(202);
    await app.architectureTurns.settle();
    const other = agent.answersSent[0]?.find((a) => a.id === 'B1')?.other_text ?? '';
    expect(other).toContain('Ask Priya');
    expect(other).not.toContain('priya@tle.example');
    expect(other).not.toContain('9876543210');

    await answer('kabir', id, [{ id: 'RB', selected: ['Write it'] }]);
    await app.architectureTurns.settle();
    expect((await decide('farah', id, { decision: 'changes_requested', comment: 'Call me on 9876543210 about DR', docVersion: 1 })).status).toBe(200);
    await app.architectureTurns.settle();
    expect(agent.approvals[0]?.comment).toContain('about DR');
    expect(agent.approvals[0]?.comment).not.toContain('9876543210');
    expect(agent.messages[0]).not.toContain('9876543210');
  });

  it('says plainly when the agent is not connected', async () => {
    const bare = await testApp({ db });
    const t = await login(bare, 'kabir', PW);
    const list = await call<{ configured: boolean }>(bare, 'GET', '/api/architecture/runs', { token: t });
    expect(list.body.data?.configured).toBe(false);
    const s = await call(bare, 'POST', '/api/architecture/runs', { token: t, body: { title: 'Exam centre booking', build: BUILD } });
    expect(s.status).toBe(503);
    await bare.close();
  });
});

describe('reading the agent’s run', () => {
  it('drops what it does not know and keeps the open round', () => {
    const s = readSession({ session_id: 'x', status: 'awaiting_input', waiting_for: 'answers', transcript: [{ type: 'weird' }, { type: 'text', text: 'hi' }, ROUND_1] });
    expect(s?.events.map((e) => e.type)).toEqual(['text', 'questions']);
    expect(s?.openRound?.questions[1]?.multiSelect).toBe(true);
    expect(readSession({ nope: true })).toBeNull();
  });

  it('accepts own words under Other and rejects unasked questions', () => {
    const round = readSession({ session_id: 'x', waiting_for: 'answers', transcript: [ROUND_1] })!.openRound!;
    expect(checkAnswers(round, [{ id: 'B1', selected: [], other: 'Hybrid' }, { id: 'E2', selected: ['SSO'] }])).toMatchObject({ ok: true });
    expect(checkAnswers(round, [{ id: 'B1', selected: ['Microservices'] }, { id: 'E2', selected: ['SSO'] }, { id: 'Z9', selected: [] }])).toMatchObject({ ok: false });
  });
});
