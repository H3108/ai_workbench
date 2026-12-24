import { openDatabase } from '../operations/database';
import { createHash } from 'node:crypto';
import type { Params } from '../../shared/contracts';
import { rpcErrorPayload } from '../../shared/bridge-errors';

const methods = new Set(['turn/start', 'turn/steer', 'thread/queue/add']);
type Receipt = { id: string; method: string; fingerprint: string; status: string; reply: string | null };

export function createSubmissionReceipts(path: string, now = Date.now) {
  const db = openDatabase(path);
  db.exec(`CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY, method TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL, reply TEXT, updated INTEGER NOT NULL
  )`);
  db.exec("UPDATE submissions SET status = 'unknown' WHERE status = 'pending'");
  db.exec('CREATE INDEX IF NOT EXISTS submission_reply_expiry ON submissions(updated) WHERE reply IS NOT NULL');
  const read = db.query<Receipt, [string]>('SELECT * FROM submissions WHERE id = ?');
  const active = new Map<string, Promise<unknown>>();
  function checkId(id: unknown): string {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid submission identifier');
    return id;
  }
  function status(rawId: unknown) {
    const row = read.get(checkId(rawId));
    return row ? { status: row.status, reply: row.reply ? JSON.parse(row.reply) : undefined } : { status: 'missing' };
  }
  async function execute(method: string, params: Params, run: (method: string, params: Params) => Promise<unknown>) {
    if (method === 'host/submission/status') return status(params.submissionId);
    if (!methods.has(method) || params.webuiSubmissionId === undefined) return run(method, params);
    const id = checkId(params.webuiSubmissionId);
    const { webuiSubmissionId, ...input } = params;
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const existing = read.get(id);
    if (existing) {
      if (existing.method !== method || existing.fingerprint !== fingerprint) throw new Error('Submission identifier already used');
      const pending = active.get(id);
      if (pending) return pending;
      const reply = existing.reply ? JSON.parse(existing.reply) : null;
      if (existing.status === 'accepted' && reply) return reply.result;
      if (existing.status === 'failed' && reply) throw Object.assign(new Error(reply.error), { code: reply.code });
      if (existing.status === 'accepted') throw Object.assign(new Error('This submission was already accepted. Open the conversation to see its result.'), { code: 'submission_uncertain' });
      throw Object.assign(new Error('Delivery could not be confirmed. Check the conversation before sending again.'), { code: 'submission_uncertain' });
    }
    db.run('INSERT INTO submissions VALUES (?, ?, ?, ?, NULL, ?)', [id, method, fingerprint, 'pending', now()]);
    const save = (status: string, reply: unknown) => db.run(
      'UPDATE submissions SET status = ?, reply = ?, updated = ? WHERE id = ?',
      [status, JSON.stringify(reply), now(), id]);
    const task = (async () => {
      let result: unknown;
      try {
        try {
          result = await run(method, input);
        } catch (error) {
          const reply = rpcErrorPayload(undefined, error);
          const uncertain = /request timed out|app-server exited|not connected|connection closed/i.test(reply.error);
          try { save(uncertain ? 'unknown' : 'failed', reply); }
          catch { throw Object.assign(new Error(reply.error), { code: 'submission_uncertain' }); }
          if (uncertain) throw Object.assign(new Error(reply.error), { code: 'submission_uncertain' });
          throw error;
        }
        try { save('accepted', { result }); }
        catch { throw Object.assign(new Error('Delivery could not be confirmed. Check the conversation before sending again.'), { code: 'submission_uncertain' }); }
        return result;
      } finally { active.delete(id); }
    })();
    active.set(id, task);
    return task;
  }
  function compact() {
    const cutoff = now() - 30 * 86400000;
    return db.run(`UPDATE submissions SET reply=NULL WHERE id IN (
      SELECT id FROM submissions WHERE updated<? AND status IN ('accepted','unknown') AND reply IS NOT NULL ORDER BY updated LIMIT 500
    )`, [cutoff]).changes;
  }
  return { execute, status, compact, drain: () => Promise.allSettled([...active.values()]), close: () => db.close() };
}
