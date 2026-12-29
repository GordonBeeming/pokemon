// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { catalogueCardViewSchema, type WantedEntry } from '@pokedex/shared';
import type { WantedFilters } from '../api/queries/wanted';
import { Wanted } from './Wanted';
import { ToastProvider } from '../ui/Toast';
import { WantedControl } from './card/WantedControl';
const mocks = vi.hoisted(() => ({
  mutate: vi.fn<(input: { cardId: string; binderId: string | null; wanted: boolean }) => void>(),
  list: vi.fn<(filters: WantedFilters, missing: boolean) => void>(),
  entries: [] as WantedEntry[],
}));
const entry: WantedEntry = {
  key: 'general:card:card',
  scope: 'general',
  binderId: null,
  binderName: null,
  cardId: 'card',
  card: catalogueCardViewSchema.parse({
    id: 'card',
    name: 'Squirtle',
    language: 'en',
    category: 'pokemon',
    setId: 'base',
    setName: 'Base Set',
    number: '63',
    pokedexNumber: 7,
    frameType: 'water',
    rarityKey: 'C',
    setCode: 'BS',
    imageLowUrl: null,
    imageHighUrl: null,
    collection: null,
    price: {
      amountAud: 3.5,
      nativeAmount: 2,
      nativeCurrency: 'USD',
      source: 'tcgplayer',
      sourceCapturedAt: '2026-11-18T00:00:00.000Z',
      fxDate: '2026-11-18',
    },
  }),
  name: 'Squirtle',
  setName: 'Base Set',
  number: '63',
  language: 'en',
  pokedexNumber: 7,
  imageLowUrl: null,
  manual: true,
  unfilled: 0,
  ownedQuantity: 1,
  placedCount: 1,
  createdAt: 1,
  targetKind: 'exact-card',
};
vi.mock('./card/CardInspector', () => ({
  CardInspector: ({
    cardId,
    onClose,
    onDirtyChange,
  }: {
    cardId: string;
    onClose: () => void;
    onDirtyChange?: (dirty: boolean) => void;
  }) => (
    <div data-testid="wanted-card-inspector">
      <span>{cardId}</span>
      <button type="button" onClick={onClose}>
        Close inspector
      </button>
      <button type="button" onClick={() => onDirtyChange?.(true)}>
        Edit notes
      </button>
    </div>
  ),
}));
vi.mock('../api/queries/binders', () => ({
  useBinders: () => ({ data: [{ id: 'binder', name: 'National' }] }),
}));
vi.mock('../api/queries/wanted', async (original) => ({
  ...(await original<typeof import('../api/queries/wanted')>()),
  useSetWanted: () => ({ mutate: mocks.mutate, isPending: false, isError: false }),
  useWantedScopes: () => ({ data: [], isPending: false, isError: false }),
  useWantedList: (filters: WantedFilters, _enabled: boolean, missing: boolean) => {
    mocks.list(filters, missing);
    return {
      isPending: false,
      isError: false,
      data: { total: mocks.entries.length, entries: mocks.entries, nextOffset: null },
    };
  },
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    params = {},
    className,
    search,
  }: {
    children: ReactNode;
    to: string;
    params?: Record<string, string>;
    className?: string;
    search?: Record<string, unknown>;
  }) => (
    <a
      className={className}
      data-search={JSON.stringify(search)}
      href={to.replace(/\$[A-Za-z]+/g, (key) => params[key.slice(1)] ?? key)}
    >
      {children}
    </a>
  ),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  mocks.mutate.mockClear();
  mocks.list.mockClear();
  mocks.entries = [entry];
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
function Page({ missing = false }: { missing?: boolean }) {
  const [search, setSearch] = useState<WantedFilters>({
    scope: 'all',
    includeUnfilled: false,
    q: '',
    sort: 'binder',
    offset: 0,
  });
  return <Wanted missing={missing} search={search} onSearch={setSearch} />;
}
for (const [device, width, height] of [
  ['phone portrait', 390, 844],
  ['phone landscape', 844, 390],
  ['tablet portrait', 768, 1024],
  ['tablet landscape', 1024, 768],
  ['desktop', 1440, 1000],
] as const) {
  it(`keeps shopping controls usable on ${device}`, () => {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
    act(() => root.render(<Page />));
    const toggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!toggle) throw new Error('Missing target toggle');
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    const scope = container.querySelector('select');
    if (!scope) throw new Error('Missing scope');
    act(() => {
      scope.value = 'binder';
      scope.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.list.mock.lastCall?.[0].scope).toBe('binder');
    expect(toggle.disabled).toBe(false);
    act(() => toggle.click());
    expect(mocks.list.mock.lastCall?.[0].includeUnfilled).toBe(true);
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Remove Squirtle"]',
    );
    expect(remove?.disabled).toBe(false);
    act(() => remove?.click());
    expect(mocks.mutate).toHaveBeenCalledWith({ cardId: 'card', binderId: null, wanted: false });
    expect(container.querySelector('.wanted-details')?.textContent).toBe('✅GeneralRemove');
    expect(container.textContent).not.toContain('Wanted marks stay');
    expect(container.querySelector('.wanted-details h2')).toBeNull();
    expect(container.querySelector('.wanted-details')?.textContent).not.toContain('owned');
    const placement = container.querySelectorAll('select')[1];
    if (!placement) throw new Error('Missing placement filter');
    act(() => {
      placement.value = 'placed';
      placement.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.list.mock.lastCall?.[0].placement).toBe('placed');
    const frame = container.querySelector('.wanted-item .card-frame');
    expect(frame?.classList.contains('card-frame-raw')).toBe(false);
    expect(frame?.textContent).toContain('#007');
    expect(frame?.textContent).toContain('BS');
    expect(frame?.querySelector('.card-frame-rarity')).not.toBeNull();
    expect(frame?.querySelector('.card-frame-price')?.textContent).toBe('~A$4');
    act(() =>
      root.render(
        <ToastProvider>
          <Page />
        </ToastProvider>,
      ),
    );
    act(() =>
      container.querySelector<HTMLButtonElement>('.wanted-item button.card-frame')?.click(),
    );
    expect(document.querySelector('.side-panel')).not.toBeNull();
    expect(document.querySelector('[data-testid="wanted-card-inspector"]')?.textContent).toContain(
      'card',
    );
    act(() =>
      [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Close inspector')
        ?.click(),
    );
    expect(document.querySelector('.side-panel')).toBeNull();
  });
}
it('marks a specific printing for General or a chosen binder without placing it', () => {
  act(() => root.render(<WantedControl cardId="card" binderId="binder" />));
  const select = container.querySelector('select');
  if (!select) throw new Error('Missing list selector');
  expect(select.value).toBe('binder');
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === 'Mark as wanted',
  );
  if (!button) throw new Error('Missing wanted control');
  act(() => button.click());
  expect(mocks.mutate).toHaveBeenLastCalledWith({
    cardId: 'card',
    binderId: 'binder',
    wanted: true,
  });
  act(() => {
    select.value = 'general';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  act(() => button.click());
  expect(mocks.mutate).toHaveBeenLastCalledWith({ cardId: 'card', binderId: null, wanted: true });
});

it('shows unowned Wanted art in full colour and only marks placed entries', () => {
  mocks.entries = [
    { ...entry, placedCount: 0, ownedQuantity: 0 },
    { ...entry, key: 'binder:card:card', binderId: 'binder', binderName: 'National' },
  ];
  act(() => root.render(<Page />));
  expect(container.querySelector<HTMLElement>('.card-frame-art')?.style.opacity).toBe('1');
  expect(container.querySelector<HTMLElement>('.card-frame')?.style.borderStyle).toBe('solid');
  expect([...container.querySelectorAll('.wanted-scope')].map((el) => el.textContent)).toEqual([
    'General',
    '✅National',
  ]);
});

it('routes each Missing preview by its target and keeps exact and ordered printings inspectable', () => {
  const base = {
    ...entry,
    binderId: 'binder',
    binderName: 'National',
    page: 5,
    cardId: null,
    manual: false,
    ownedQuantity: 0,
    unfilled: 1,
  };
  mocks.entries = [
    { ...base, key: 'any', targetKind: 'pokemon' },
    { ...base, key: 'artist', targetKind: 'illustrator', name: 'Asako Ito', unfilled: 2 },
    { ...base, key: 'set', targetKind: 'set', name: 'Base Set', setId: 'base', language: 'ja' },
    { ...base, key: 'trainer', targetKind: 'trainer', groupKey: 'misty', name: 'Misty' },
    {
      ...base,
      key: 'energy',
      targetKind: 'energy',
      card: null,
      pokedexNumber: null,
      name: 'Any energy',
      groupKey: 'all',
    },
    { ...base, key: 'exact', cardId: 'card' },
    { ...base, key: 'ordered', cardId: 'card', orderedCount: 1, targetKind: 'pokemon' },
  ];
  act(() =>
    root.render(
      <ToastProvider>
        <Page missing />
      </ToastProvider>,
    ),
  );
  expect(mocks.list.mock.lastCall?.[1]).toBe(true);
  expect(container.querySelector('h1')?.textContent).toBe('Missing');
  expect(
    container.querySelector('.wanted-toggle, .wanted-remove, [aria-label="Placed in binder"]'),
  ).toBeNull();
  expect(
    container.querySelector(
      'option[value="general"], option[value="placed"], option[value="newest"]',
    ),
  ).toBeNull();
  const links = [...container.querySelectorAll<HTMLAnchorElement>('a.missing-target')];
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/catalogue',
    '/catalogue',
    '/catalogue',
    '/catalogue',
    '/catalogue',
  ]);
  expect(links.map((link): unknown => JSON.parse(link.dataset.search ?? '{}'))).toMatchObject([
    { dex: 7 },
    { artist: 'Asako Ito' },
    { set: ['base'], language: 'ja' },
    { trainer: 'misty' },
    { energy: 'all' },
  ]);
  expect(links[1]?.textContent).toContain('Any card by Asako Ito');
  expect(links[4]?.lastElementChild?.textContent).toBe('Any energy');
  expect(links[1]?.querySelector('.card-frame-code')?.textContent).toContain('BS');
  expect(container.textContent).toContain('National · ×2');
  const buttons = container.querySelectorAll<HTMLButtonElement>('button.card-frame');
  expect(buttons).toHaveLength(2);
  expect(buttons[1]?.textContent).toContain('Ordered');
  act(() => buttons[0]?.click());
  expect(document.querySelector('[data-testid="wanted-card-inspector"]')?.textContent).toContain(
    'card',
  );
});
