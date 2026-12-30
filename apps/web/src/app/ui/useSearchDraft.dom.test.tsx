// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SEARCH_DEBOUNCE_MS, useSearchDraft } from './useSearchDraft';

let root: Root;
let container: HTMLDivElement;
const search = vi.fn<(query: string) => void>();

function Search({ value }: { value: string }) {
  const { draft, setDraft, submit, reset } = useSearchDraft(value, search);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit(draft);
      }}
    >
      <input value={draft} onChange={(event) => setDraft(event.target.value)} />
      <button type="button" onClick={reset}>
        Reset draft
      </button>
    </form>
  );
}

function render(value: string) {
  act(() => root.render(<Search value={value} />));
}

function type(value: string) {
  const input = container.querySelector('input');
  if (!input) throw new Error('Missing search input');
  act(() => {
    // Bypass React's value tracker, as a native edit does.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe(value);
}

function tick(ms = SEARCH_DEBOUNCE_MS) {
  act(() => void vi.advanceTimersByTime(ms));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  search.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('updates the input immediately and searches once after the last edit', () => {
  render('');
  type('Squi');
  tick(100);
  type('Squirtle');
  tick(SEARCH_DEBOUNCE_MS - 1);
  expect(search).not.toHaveBeenCalled();
  tick(1);
  expect(search.mock.calls).toEqual([['Squirtle']]);
});

it('preserves a newer edit when the URL acknowledges the previous search', () => {
  render('');
  type('Squi');
  tick();
  type('Squirtle');
  render('Squi');
  expect(container.querySelector('input')?.value).toBe('Squirtle');
  tick();
  expect(search.mock.calls).toEqual([['Squi'], ['Squirtle']]);
});

it('drops pending edits when navigation changes the applied search', () => {
  render('007');
  type('008');
  render('025');
  expect(container.querySelector('input')?.value).toBe('025');
  tick();
  expect(search).not.toHaveBeenCalled();
});

it('cancels the pending search when the form is submitted', () => {
  render('');
  type('007');
  act(() => {
    container
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  });
  tick();
  expect(search.mock.calls).toEqual([['007']]);
});

it('cancels pending edits when leaving a search context with the same applied query', () => {
  render('');
  type('Pikachu');
  act(() => container.querySelector('button')?.click());
  expect(container.querySelector('input')?.value).toBe('');
  tick();
  expect(search).not.toHaveBeenCalled();
});
