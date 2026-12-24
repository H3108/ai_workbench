import { expect, test } from 'bun:test';
import { groupThreads, titleOf } from '../../public/codex/conversation/thread-sidebar.ts';

test('sidebar preserves thread order within a project and sorts groups by latest activity', () => {
  const threads = [
    { id: 'old', sidebarProject: { id: 'a', name: 'Alpha' }, updatedAt: 10 },
    { id: 'standalone', projectless: true, updatedAt: 20 },
    { id: 'recent', sidebarProject: { id: 'a', name: 'Alpha' }, updatedAt: 5, recencyAt: 30 },
    { id: 'folder', cwd: '/repo/', updatedAt: 15 },
  ];
  const groups = groupThreads(threads, [{ id: 'a' }, { id: 'b', cwd: '/empty', name: 'Beta' }]);
  expect(groups.map(group => group.key)).toEqual(['project:a', '__tasks__', '/repo', 'project:b']);
  expect(groups[0].threads.map(thread => thread.id)).toEqual(['old', 'recent']);
  expect(groups[3]).toMatchObject({ name: 'Beta', cwd: '/empty', threads: [] });
  expect(titleOf({ preview: '   one\n two ' })).toBe('one two');
});

test('pins projects and chats independently and groups unregistered history under tasks', () => {
  const threads = [
    { id: 'older', sidebarProject: { id: 'a' }, updatedAt: 1 },
    { id: 'recent', sidebarProject: { id: 'a' }, updatedAt: 2 },
    { id: 'demo', cwd: '/unregistered', updatedAt: 3 },
  ];
  const groups = groupThreads(threads, [{ id: 'a' }], {
    unregisteredAsTasks: true,
    pinnedProjects: new Set(['a']),
    pinnedThreads: new Set(['recent']),
  });
  expect(groups.map(group => group.key)).toEqual(['project:a', '__tasks__']);
  expect(groups.map(group => group.threads.map(thread => thread.id))).toEqual([['recent', 'older'], ['demo']]);
});
