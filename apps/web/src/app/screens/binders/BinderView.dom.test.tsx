// @vitest-environment happy-dom
import { act, useState, type ReactElement } from 'react';
import { cardIdSchema, binderRotationRequestSchema } from '@pokedex/shared';
import {
  copyCardsToClipboard,
  clearCardClipboard,
  readCardClipboard,
} from '../catalogue/card-clipboard';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BinderSearch } from '../../routes/search-params';
import { BinderDetail } from '../BinderDetail';
import { FakeServer, flush, makeBinder, renderWithProviders, waitFor } from './test-harness';

async function step(action: () => unknown): Promise<void> {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

let container: HTMLDivElement;
let root: Root | undefined;
let server: FakeServer;
let switchBinder: (binderId: string) => void = () => undefined;
let initialSearch: BinderSearch = { page: 1, q: '' };
let currentSearch: BinderSearch = initialSearch;
// When set, route changes are held until released, so a test can look at the screen in
// between a keypress and the URL it asks for.
let holdSearches = false;
let held: BinderSearch[] = [];
let releaseSearches: () => void = () => undefined;

function Screen(): ReactElement {
  const [binderId, setBinderId] = useState('binder_a');
  const [search, setSearch] = useState<BinderSearch>(initialSearch);
  currentSearch = search;
  releaseSearches = () => {
    holdSearches = false;
    const next = held.at(-1);
    held = [];
    if (next) setSearch(next);
  };
  switchBinder = (next) => {
    // Opening another binder by URL: new id, and that URL's own (empty) search.
    setBinderId(next);
    setSearch({ page: 1, q: '' });
  };
  return (
    <BinderDetail
      binderId={binderId}
      search={search}
      onSearch={(next) => {
        if (holdSearches) held.push(next);
        else setSearch(next);
      }}
      onOpenLibrary={() => undefined}
    />
  );
}

function pocket(at: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(`[data-pocket="${at}"]`);
  if (!element) throw new Error(`pocket ${at} is not rendered`);
  return element;
}

async function key(
  target: Element,
  name: string,
  modifiers: KeyboardEventInit = {},
): Promise<void> {
  await step(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...modifiers }),
    );
  });
}

async function focusedKey(name: string): Promise<void> {
  const target = document.activeElement ?? document.body;
  await key(target, name);
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  await step(() => {
    // React tracks the value through the prototype setter, so go through it.
    Reflect.set(HTMLInputElement.prototype, 'value', value, input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function mount(): Promise<void> {
  const rendered = await renderWithProviders(container, () => <Screen />);
  root = rendered.root;
  await waitFor(() => container.querySelector('[data-pocket="0:0:0"]') !== null);
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  initialSearch = { page: 1, q: '' };
  server = new FakeServer([makeBinder('binder_a', 'Alpha'), makeBinder('binder_b', 'Beta')]);
  server.install();
});

afterEach(async () => {
  await step(() => root?.unmount());
  root = undefined;
  container.remove();
  clearCardClipboard();
  vi.unstubAllGlobals();
});

it('keeps activity in the toolbar and copied cards available without banners', async () => {
  copyCardsToClipboard([
    { id: cardIdSchema.parse('copied-card'), name: 'Squirtle', setName: 'Base', number: '63' },
  ]);
  await mount();
  const activity = Array.from(container.querySelectorAll('.binder-toolbar a')).find(
    (button) => button.textContent === 'Activity',
  );
  expect(activity).toBeDefined();
  expect(container.querySelector('.binder-activity')).toBeNull();
  expect(
    Array.from(container.querySelectorAll('.binder-banner')).some((banner) =>
      banner.textContent?.includes('Clear copied'),
    ),
  ).toBe(false);
  expect(readCardClipboard()?.cards).toHaveLength(1);
  await step(() => pocket('0:0:0').click());
  expect(container.textContent).toContain('Paste here');
  const paste = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Paste here',
  );
  if (!paste) throw new Error('Missing paste action');
  await step(() => paste.click());
  await waitFor(() => document.querySelector('[role="dialog"] .paste-clear') !== null);
  const clear = document.querySelector<HTMLButtonElement>('[role="dialog"] .paste-clear');
  if (!clear) throw new Error('Missing clipboard clear action');
  await step(() => clear.click());
  expect(readCardClipboard()).toBeNull();
  await waitFor(() => document.querySelector('[role="dialog"]') === null);
});

it('does not paste into the old selection when arrow keys focus a different pocket', async () => {
  await mount();
  const first = pocket('0:0:0');
  const second = pocket('0:0:1');
  await step(() => {
    first.click();
    first.focus();
  });
  await key(first, 'c', { metaKey: true });
  await key(first, 'ArrowRight');
  expect(document.activeElement).toBe(second);
  await key(second, 'v', { metaKey: true });
  const writes = () => server.requests.filter((request) => request.path.endsWith('/pocket-target'));
  expect(writes()).toHaveLength(0);

  await step(() => second.click());
  await key(second, 'v', { metaKey: true });
  await waitFor(() => writes().length === 1);
  expect(writes()[0]?.body).toMatchObject({
    at: { page: 0, row: 0, column: 1 },
    target: { kind: 'pokemon', pokemonNumber: 1 },
  });
});

it('links to the activity page with a return to the current binder page', async () => {
  await mount();
  const link = Array.from(container.querySelectorAll<HTMLAnchorElement>('.binder-toolbar a')).find(
    (a) => a.textContent === 'Activity',
  );
  expect(link?.getAttribute('href')).toContain('/binders/binder_a/activity');
  expect(link?.getAttribute('href')).toContain('returnPage=1');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

describe('BinderView Move card', () => {
  it('keeps the confirmation open and explains a conflicting unplacement', async () => {
    const binder = server.binders[0];
    const slot = binder?.pages[0]?.[0];
    if (!binder || !slot) throw new Error('Missing binder fixture');
    slot.assignedCardId = 'placed-card';
    server.overrides.push((request) => {
      if (request.method !== 'PUT' || !request.path.endsWith('/assignment')) return undefined;
      slot.assignedCardId = null;
      binder.revision += 1;
      return { status: 409, body: { ok: false, error: 'binder_revision_conflict' } };
    });
    await mount();
    await step(() => pocket('0:0:0').click());
    const open = [...container.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === 'Move card',
    );
    if (!open) throw new Error('Missing Move card action');
    await step(() => open.click());
    const confirm = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === 'Move card',
    );
    if (!confirm) throw new Error('Missing confirmation');
    await step(() => confirm.click());
    await waitFor(
      () => document.body.textContent?.includes('This card is no longer placed') === true,
    );
    expect(confirm.disabled).toBe(true);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(slot).toMatchObject({ entryKind: 'pokemon', pokemonNumber: 1, assignedCardId: null });
    expect(server.count('PUT', '/assignment')).toBe(1);
    expect(server.count('PUT', '/slot')).toBe(0);
  });

  it('only clears the assignment after confirmation, preserving a set target', async () => {
    const slot = server.binders[0]?.pages[0]?.[0];
    if (!slot) throw new Error('Missing binder fixture');
    Object.assign(slot, {
      entryKind: 'set',
      pokemonNumber: null,
      setId: '30th',
      setLanguage: 'en',
      setName: '30th Celebration',
      assignedCardId: 'placed-card',
    });
    await mount();
    await step(() => pocket('0:0:0').click());
    const move = [...container.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === 'Move card',
    );
    if (!move) throw new Error('Missing Move card action');
    await step(() => move.click());
    expect(document.body.textContent).toContain('30th Celebration');
    expect(document.body.textContent).toContain('without removing your owned copy');
    expect(server.count('PUT', '/assignment')).toBe(0);
    const confirm = [...document.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === 'Move card',
    );
    if (!confirm) throw new Error('Missing confirmation');
    await step(() => confirm.click());
    await waitFor(() => server.count('PUT', '/assignment') === 1);
    expect(server.requests.find((item) => item.path.endsWith('/assignment'))?.body).toEqual({
      at: { page: 0, row: 0, column: 0 },
      cardId: null,
      expectedRevision: 3,
    });
    expect(slot).toMatchObject({ entryKind: 'set', setId: '30th', assignedCardId: null });
    expect(
      server.requests.some(
        (item) => item.method !== 'GET' && item.path.startsWith('/api/collection'),
      ),
    ).toBe(false);
    expect(server.count('PUT', '/slot')).toBe(0);
  });
});

describe('BinderView move mode', () => {
  it('picks up with m, chooses with arrows, drops with Enter using the seen revision', async () => {
    await mount();
    const source = pocket('0:0:0');
    source.focus();
    await key(source, 'm');
    expect(container.textContent).toContain('Moving #001 Bulbasaur');

    for (const step of ['ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowRight'])
      await focusedKey(step);
    expect(pocket('0:2:2').className).toContain('pocket-move-cursor');
    await focusedKey('Enter');
    await waitFor(() => server.count('POST', '/swap') === 1);

    const swap = server.requests.find((request) => request.path.endsWith('/swap'));
    expect(swap?.body).toEqual({
      source: { page: 0, row: 0, column: 0 },
      target: { page: 0, row: 2, column: 2 },
      expectedRevision: 3,
    });
    await waitFor(() => !container.textContent?.includes('Moving #001'));
  });

  it('Escape cancels an armed move without writing anything', async () => {
    await mount();
    const source = pocket('0:0:1');
    source.focus();
    await key(source, 'm');
    expect(container.textContent).toContain('Moving #002 Ivysaur');
    await focusedKey('Escape');
    expect(container.textContent).not.toContain('Moving #002');
    expect(server.count('POST', '/swap')).toBe(0);
  });
});

describe('BinderView revision conflicts', () => {
  it('shows what changed on a 409 and only retries when asked', async () => {
    server.overrides.push((request) =>
      request.path.endsWith('/swap')
        ? { status: 409, body: { ok: false, error: 'binder_revision_conflict', requestId: 'r1' } }
        : undefined,
    );
    await mount();
    const source = pocket('0:0:0');
    source.focus();
    await key(source, 'm');
    for (const step of ['ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowRight'])
      await focusedKey(step);
    await focusedKey('Enter');

    await waitFor(() => container.textContent?.includes('changed elsewhere') === true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Nothing of yours was saved',
    );
    expect(server.count('POST', '/swap')).toBe(1);
    // The page was reloaded to show the latest state...
    expect(
      server.requests.filter((request) => request.path.includes('?page=0')).length,
    ).toBeGreaterThan(1);

    // ...and nothing retries on its own.
    await flush(20);
    expect(server.count('POST', '/swap')).toBe(1);

    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Try again on the latest',
    );
    if (!retry) throw new Error('retry button missing');
    await step(() => retry.click());
    await waitFor(() => server.count('POST', '/swap') === 2);
  });
});

describe('BinderView state that belongs to one binder', () => {
  it('never carries a picked-up card into a different binder', async () => {
    await mount();
    const source = pocket('0:0:0');
    source.focus();
    await key(source, 'm');
    expect(container.textContent).toContain('Moving #001 Bulbasaur');

    await step(() => switchBinder('binder_b'));
    await waitFor(() => container.querySelector('h1')?.textContent === 'Beta');
    await flush();
    expect(container.textContent).not.toContain('Moving');
    expect(container.querySelector('.pocket-move-source')).toBeNull();
  });

  it('drops an unsubmitted page-jump value when another binder opens', async () => {
    await mount();
    const jump = container.querySelector<HTMLInputElement>('input[aria-label="Go to page"]');
    if (!jump) throw new Error('page jump input missing');
    await setInput(jump, '45');
    expect(jump.value).toBe('45');

    await step(() => switchBinder('binder_b'));
    await waitFor(() => container.querySelector('h1')?.textContent === 'Beta');
    const fresh = container.querySelector<HTMLInputElement>('input[aria-label="Go to page"]');
    expect(fresh?.value).toBe('');
  });
});

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button "${label}" is not rendered`);
  return found;
}

describe('BinderView drafts', () => {
  async function openDraft(): Promise<void> {
    const alpha = server.binders[0];
    if (!alpha) throw new Error('fixture missing');
    alpha.draft = { versionId: 'binder_a_v2', revision: 5 };
    initialSearch = { page: 1, q: '', v: 'binder_a_v2' };
    await mount();
    await waitFor(() => container.textContent?.includes('You’re editing a draft') === true);
    await step(() => button('Manage binder').click());
    await step(() => button('Discard draft').click());
  }

  it('discards a draft only after confirming, with the revision it last saw, then shows the active binder', async () => {
    await openDraft();
    expect(server.count('DELETE', '/binder_a_v2')).toBe(0);
    await step(() => button('Discard draft').click());
    await waitFor(() => server.count('DELETE', '/binder_a_v2') === 1);

    const request = server.requests.find((item) => item.method === 'DELETE');
    expect(request?.path).toBe('/api/binders/versions/binder_a_v2');
    expect(request?.body).toEqual({ expectedRevision: 5 });
    await waitFor(() => currentSearch.v === undefined);
    await waitFor(() => !container.textContent?.includes('You’re editing a draft'));
    expect(document.body.textContent).toContain('Draft discarded. The active binder is unchanged.');
  });

  it('explains a refusal and keeps the draft open', async () => {
    server.overrides.push((request) =>
      request.method === 'DELETE'
        ? { status: 409, body: { ok: false, error: 'binder_revision_conflict', requestId: 'r' } }
        : undefined,
    );
    await openDraft();
    await step(() => button('Discard draft').click());
    await waitFor(() => document.body.textContent?.includes('changed elsewhere') === true);
    expect(currentSearch.v).toBe('binder_a_v2');
    expect(server.count('DELETE', '/binder_a_v2')).toBe(1);
  });
});

it('rotates through the binder write path without piling up visual success toasts', async () => {
  const binder = server.binders[0];
  const slot = binder?.pages[0]?.[0];
  if (!binder || !slot) throw new Error('Missing binder fixture');
  slot.assignedCardId = 'placed-card';
  server.overrides.push((request) => {
    if (request.method !== 'PUT' || !request.path.endsWith('/rotation')) return undefined;
    const body = binderRotationRequestSchema.parse(request.body);
    slot.rotation = body.rotation;
    binder.revision++;
    return server.handle({
      method: 'GET',
      path: `/api/binders/versions/${binder.versionId}?page=0&limit=1`,
      body: undefined,
    });
  });
  await mount();
  await step(() => pocket('0:0:0').click());
  const rotate = () => {
    const button = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Rotate display',
    );
    if (!button) throw new Error('Missing Rotate');
    return button;
  };
  await step(() => rotate().click());
  await waitFor(() => slot.rotation === 90 && !rotate().disabled);
  await step(() => rotate().click());
  await waitFor(() => slot.rotation === 180 && !rotate().disabled);
  const writes = server.requests.filter((r) => r.method === 'PUT' && r.path.endsWith('/rotation'));
  expect(writes.map((r) => binderRotationRequestSchema.parse(r.body).rotation)).toEqual([90, 180]);
  expect(document.querySelector('.toast-viewport')?.textContent).not.toContain('Display rotated');
});

describe('BinderView spread keyboard', () => {
  const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

  beforeEach(() => {
    // happy-dom has no layout; a wide track parent is what makes the screen spread.
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1800,
    });
    server = new FakeServer([makeBinder('binder_a', 'Alpha', 6)]);
    server.install();
    initialSearch = { page: 2, q: '' };
    holdSearches = false;
    held = [];
  });
  afterEach(() => {
    if (clientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidth);
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
  });

  it('moves focus to the new spread on a turn, and the left-behind pocket stops acting', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const leaving = pocket('1:0:0');
    leaving.focus();
    await key(leaving, 'PageDown');
    await waitFor(() => currentSearch.page === 4);
    await waitFor(() => document.activeElement === pocket('3:0:0'));
    // Page 2 is still drawn as a clipped neighbour; its keys must not arm a move.
    await key(pocket('1:0:0'), 'm');
    expect(container.textContent).not.toContain('Moving');
  });

  it('carries focus across the binding to the exact partner pocket', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const edge = pocket('1:1:2');
    edge.focus();
    await key(edge, 'ArrowRight');
    await waitFor(() => currentSearch.page === 3);
    await waitFor(() => document.activeElement === pocket('2:1:0'));
    await key(pocket('2:1:0'), 'ArrowLeft');
    await waitFor(() => currentSearch.page === 2);
    await waitFor(() => document.activeElement === pocket('1:1:2'));
  });

  it('keeps focus where it is until the route has made the partner page current', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const edge = pocket('1:1:2');
    edge.focus();
    holdSearches = true;
    await key(edge, 'ArrowRight');
    await flush();
    expect(document.activeElement).toBe(edge);
    await step(() => releaseSearches());
    await waitFor(() => document.activeElement === pocket('2:1:0'));
  });

  it('drops an armed move where focus followed a page turn, not at the old cursor', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const source = pocket('1:0:0');
    source.focus();
    await key(source, 'm');
    await focusedKey('ArrowDown');
    await key(document.activeElement ?? document.body, 'PageDown');
    await waitFor(() => currentSearch.page === 4);
    await waitFor(() => document.activeElement === pocket('3:0:0'));
    await focusedKey('Enter');
    await waitFor(() => server.count('POST', '/swap') === 1);
    const swap = server.requests.find((request) => request.path.endsWith('/swap'));
    expect(swap?.body).toMatchObject({
      source: { page: 1, row: 0, column: 0 },
      target: { page: 3, row: 0, column: 0 },
    });
  });

  it('picks up from the pocket that has focus on the partner page, and says so in the URL', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    // Focus without a click: the URL still names page 2.
    const partner = pocket('2:0:0');
    partner.focus();
    await key(partner, 'm');
    await waitFor(() => currentSearch.mode === 'move');
    expect(currentSearch.page).toBe(3);
    expect(currentSearch.sel).toBe('binder_a_page2:0:0');
  });

  it('drops a keyboard move on the focused pocket after a direct page change', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const source = pocket('1:0:0');
    source.focus();
    await key(source, 'm');
    await focusedKey('ArrowDown');
    // The page form moves to page 3 (same spread) and leaves the cursor on page 2.
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Go to page"]');
    const go = [...container.querySelectorAll('.page-jump button')].find(
      (button) => button.textContent === 'Go',
    );
    if (!input || !go) throw new Error('Missing page jump form');
    await setInput(input, '3');
    await step(() => (go as HTMLButtonElement).click());
    await waitFor(() => currentSearch.page === 3);
    const target = pocket('2:0:1');
    target.focus();
    await key(target, 'Enter');
    await waitFor(() => server.count('POST', '/swap') === 1);
    const swap = server.requests.find((request) => request.path.endsWith('/swap'));
    expect(swap?.body).toMatchObject({
      source: { page: 1, row: 0, column: 0 },
      target: { page: 2, row: 0, column: 1 },
    });
  });

  it('keeps an armed move when a slow write settles after picking up on the partner page', async () => {
    const binder = server.binders[0];
    const slot = binder?.pages[1]?.[0];
    if (!binder || !slot) throw new Error('Missing binder fixture');
    slot.assignedCardId = 'placed-card';
    server.overrides.push((request) => {
      if (request.method !== 'PUT' || !request.path.endsWith('/rotation')) return undefined;
      slot.rotation = binderRotationRequestSchema.parse(request.body).rotation;
      binder.revision++;
      return server.handle({
        method: 'GET',
        path: `/api/binders/versions/${binder.versionId}?page=1&limit=1`,
        body: undefined,
      });
    });
    const inner = globalThis.fetch;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) =>
      init?.method === 'PUT' && input.endsWith('/rotation')
        ? gate.then(() => inner(input, init))
        : inner(input, init),
    );
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    await step(() => pocket('1:0:0').click());
    const rotate = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Rotate display',
    );
    if (!rotate) throw new Error('Missing Rotate');
    await step(() => rotate.click());
    const partner = pocket('2:0:0');
    partner.focus();
    await key(partner, 'm');
    await waitFor(() => currentSearch.mode === 'move');
    expect(currentSearch.page).toBe(3);
    await step(() => release());
    await waitFor(() => slot.rotation === 90);
    await flush();
    expect(currentSearch.mode).toBe('move');
    expect(currentSearch.page).toBe(3);
  });

  it('steps an armed move from the focused pocket after a direct page change', async () => {
    await mount();
    await waitFor(() => container.querySelector('.binder-page-focused') !== null);
    const source = pocket('1:0:0');
    source.focus();
    await key(source, 'm');
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Go to page"]');
    const go = [...container.querySelectorAll('.page-jump button')].find(
      (button) => button.textContent === 'Go',
    );
    if (!input || !go) throw new Error('Missing page jump form');
    await setInput(input, '3');
    await step(() => (go as HTMLButtonElement).click());
    await waitFor(() => currentSearch.page === 3);
    const here = pocket('2:1:1');
    here.focus();
    await key(here, 'ArrowRight');
    // The cursor continues from the focused pocket on page 3, not from page 2's.
    expect(pocket('2:1:2').className).toContain('pocket-move-cursor');
    expect(document.activeElement).toBe(pocket('2:1:2'));
  });
});
