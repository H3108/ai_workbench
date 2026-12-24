import type { TaskPage } from '../../shared/operations';
import { el } from './operations.js';

export function dayGroup(at: number, today: Date) {
  const date = new Date(at);
  const midnight = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = (midnight(today) - midnight(date)) / 86400000;
  return days <= 0 ? '今天' : days === 1 ? '昨天' : days < 7 ? '近 7 天' : '更早';
}

interface SavedView {
  search: string;
  values: Record<string, string>;
  offset: number;
  limit: string;
  expanded: string[];
  turnOffsets: [string, number][];
  quick: string;
  scroll: number;
}

export function taskPaging(root: HTMLElement, refresh: () => void) {
  const form = root.querySelector('form')!;
  const input = (name: string) => form.elements.namedItem(name) as HTMLSelectElement;
  const list = root.querySelector<HTMLElement>('.op-list')!;
  const prev = root.querySelector<HTMLButtonElement>('[name=previous]')!;
  const more = root.querySelector<HTMLButtonElement>('[name=more]')!;
  const pagination = root.querySelector<HTMLElement>('.task-pagination')!;
  const limit = pagination.querySelector<HTMLSelectElement>('[name=limit]')!;
  const jump = pagination.querySelector<HTMLFormElement>('[data-jump]')!;
  const target = jump.querySelector('input')!;
  const bar = root.querySelector<HTMLElement>('.task-quick')!;
  const chips = [...bar.querySelectorAll<HTMLButtonElement>('button')];
  const names = ['range', 'source', 'status', 'cwd'];
  const saved: SavedView | undefined = history.state?.taskView;
  const turnOffsets = new Map<string, number>(saved?.turnOffsets);
  const expanded = new Set<string>(saved?.expanded);
  limit.value = saved?.limit ?? '20';
  if (saved) {
    for (const name of names) {
      const value = saved.values[name];
      if (name === 'cwd' && value) input(name).add(new Option(value, value));
      input(name).value = value;
    }
    input('q').value = saved.search;
  }
  let search = input('q').value.trim();
  const requestedQuick = new URLSearchParams(location.search).get('quick') ?? '';
  let quick = saved?.quick ?? (chips.some(chip => chip.dataset.quick === requestedQuick) ? requestedQuick : '');
  if (quick) input('status').value = '';
  let offset = saved?.offset ?? 0;
  let first = '', last = '', after = '', before = '';
  let scroll = saved?.scroll;
  let loading = false;

  function save() {
    if (root.hidden) return;
    const values = Object.fromEntries(names.map(name => [name, input(name).value]));
    const taskView: SavedView = { search, values, quick, limit: limit.value, offset, scroll: scroll ?? window.scrollY,
      expanded: [...expanded], turnOffsets: [...turnOffsets] };
    history.replaceState({ ...history.state, taskView }, '');
  }
  list.onclick = event => {
    if (!(event.target instanceof Element) || !event.target.closest('a')) return;
    save();
  };

  function change(next = 0, direction?: 'next' | 'prev') {
    after = direction === 'next' ? last : '';
    before = direction === 'prev' ? first : '';
    expanded.clear();
    turnOffsets.clear();
    offset = next;
    scroll = undefined;
    loading = true;
    prev.disabled = more.disabled = true;
    list.replaceChildren(el('p', '正在加载任务…', 'op-empty muted'));
    save();
    refresh();
  }
  function clear(range = 'recent') {
    input('range').value = range;
    for (const name of ['source', 'status', 'cwd', 'q']) input(name).value = '';
    quick = search = '';
    change();
  }
  root.querySelector<HTMLButtonElement>('[data-clear-task-filters]')!.onclick = () =>
    clear(new URLSearchParams(location.search).has('scheduleId') ? 'all' : 'recent');
  prev.onclick = () => change(Math.max(0, offset - Number(limit.value)), 'prev');
  more.onclick = () => change(offset + Number(limit.value), 'next');
  limit.onchange = () => change();
  jump.onsubmit = event => {
    event.preventDefault();
    change((target.valueAsNumber - 1) * Number(limit.value));
  };
  form.onsubmit = event => {
    event.preventDefault();
    search = input('q').value.trim();
    change();
  };
  input('q').oninput = () => {
    if (search && !input('q').value) {
      search = '';
      change();
    }
  };
  form.onchange = event => {
    if (!(event.target instanceof HTMLSelectElement)) return;
    if (event.target === input('status')) quick = '';
    change();
  };
  for (const chip of chips) {
    chip.dataset.label ??= chip.textContent ?? '';
    chip.onclick = () => {
      quick = chip.dataset.quick!;
      input('status').value = '';
      change();
    };
  }
  function queryString() {
    const query = new URLSearchParams({ view: 'conversations', summary: '1', offset: String(offset), limit: limit.value });
    for (const name of names) if (input(name).value) query.set(name, input(name).value);
    if (search) query.set('q', search);
    if (quick) query.set('quick', quick);
    if (after) query.set('after', after);
    if (before) query.set('before', before);
    const schedule = new URLSearchParams(location.search).get('scheduleId');
    if (schedule) query.set('scheduleId', schedule);
    for (const id of expanded) query.append('expand', id);
    for (const [id, start] of turnOffsets) query.set('turnOffset.' + id, String(start));
    return query.toString();
  }
  function update(page: TaskPage) {
    const size = Number(limit.value);
    const pages = Math.max(1, Math.ceil((page.total ?? 0) / size));
    if (offset && !page.tasks.length && page.total !== undefined && offset >= page.total) {
      change((pages - 1) * size);
      return false;
    }
    first = page.tasks[0]?.id ?? '';
    last = page.tasks.at(-1)?.id ?? '';
    prev.disabled = !offset;
    more.disabled = !page.more;
    const current = 1 + Math.floor(offset / size);
    const pageNumber = pagination.querySelector<HTMLElement>('[data-page-number]')!;
    pageNumber.textContent = page.total == null ? '第 ' + current + ' 页' : current + ' / ' + pages + ' 页';
    pagination.querySelector<HTMLElement>('[data-task-total]')!.textContent = page.total == null ? '' : '共 ' + page.total + ' 个对话';
    pagination.hidden = !offset && !page.more && (page.total ?? 0) <= 20 && size === 20;
    jump.hidden = pages <= 1;
    target.max = String(pages);
    if (document.activeElement !== target) target.value = String(current);
    bar.hidden = !page.facets;
    root.querySelector<HTMLElement>('[data-task-count-scope]')!.hidden = !page.facets;
    if (page.facets) for (const chip of chips) {
      const key = chip.dataset.quick!;
      const count = page.facets[(key || 'all') as keyof typeof page.facets];
      chip.hidden = count === undefined;
      chip.setAttribute('aria-pressed', String(quick === key));
      chip.textContent = chip.dataset.label + ' ' + (count ?? 0);
    }
    return true;
  }
  function restored() {
    if (scroll !== undefined) {
      window.scrollTo(0, scroll);
      scroll = undefined;
    } else if (loading && list.getBoundingClientRect().top < 0) form.scrollIntoView({ block: 'start' });
    loading = false;
  }
  return { queryString, update, restored, expanded, turnOffsets, save, clear,
    get filtered() { return Boolean(quick || search || names.some(name =>
      name === 'range' ? !['recent', 'all'].includes(input(name).value) : input(name).value)); },
    get search() { return search; }, get loading() { return loading; } };
}
