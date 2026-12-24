import { isRecord, isTaskTurn } from '../../../shared/contracts';
import { DEFAULT_TURN_PAGE_SIZE } from '../core/ui-core';
import type { Rpc, Thread, Turn } from '../types';

export function createHistory(rpc: Rpc) {
  let legacy = false;
  async function page(threadId: string, cursor?: string) {
    const result = await rpc('thread/turns/list', {
      threadId,
      limit: DEFAULT_TURN_PAGE_SIZE,
      sortDirection: 'desc',
      itemsView: 'full',
      cursor,
    });
    if (!Array.isArray(result.data) || !result.data.every(isTaskTurn)) throw new Error('Invalid turn page');
    const next = typeof result.nextCursor === 'string' && result.nextCursor !== cursor ? result.nextCursor : null;
    return { turns: [...result.data].reverse(), next };
  }
  async function open(threadId: string, knownThread = false) {
    const read = async (includeTurns: boolean): Promise<Thread> => {
      const { thread } = await rpc('thread/read', { threadId, includeTurns });
      if (!isRecord(thread) || thread.id !== threadId || typeof thread.cwd !== 'string')
        throw new Error('Invalid thread metadata');
      return thread;
    };
    if (legacy) return { thread: await read(true), cursor: null };
    // Listed threads have already passed server-side workspace validation.
    // Start the paginated read with the metadata read to save a network round trip.
    const pendingPage = knownThread ? page(threadId).then(value => ({ value }), error => ({ error })) : null;
    const thread = await read(false);
    // Some older servers include the full history even for metadata reads.
    if (thread.turns?.length) return { thread, cursor: null };
    try {
      const pending = pendingPage ? await pendingPage : null;
      if (pending && 'error' in pending) throw pending.error;
      const { turns, next } = pending && 'value' in pending ? pending.value : await page(threadId);
      return { thread: { ...thread, turns }, cursor: next };
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !/unknown method|method not found|unsupported method|not available to browser|-32601/i.test(error.message)
      )
        throw error;
      legacy = true;
      return { thread: await read(true), cursor: null };
    }
  }
  return { open, page };
}
export type HistoryPage = (threadId: string, cursor: string) => Promise<{ turns: Turn[]; next: string | null }>;
