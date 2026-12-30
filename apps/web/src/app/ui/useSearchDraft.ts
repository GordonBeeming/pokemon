import { useEffect, useEffectEvent, useRef, useState } from 'react';

export const SEARCH_DEBOUNCE_MS = 250;

export function useSearchDraft<T>(
  value: T,
  onSearch: (draft: T) => void,
  equal: (left: T, right: T) => boolean = Object.is,
) {
  const [source, setSource] = useState(value);
  const [draft, setDraft] = useState(value);
  const [submitted, setSubmitted] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  if (!Object.is(source, value)) {
    setSource(value);
    // A URL update from our own search can arrive after the user starts their next edit.
    if (!equal(value, submitted)) setDraft(value);
    setSubmitted(value);
  }

  function submit(next: T) {
    clearTimeout(timer.current);
    setSubmitted(next);
    onSearch(next);
  }

  const submitAfterPause = useEffectEvent(submit);
  useEffect(() => {
    if (equal(draft, submitted)) return;
    timer.current = setTimeout(() => submitAfterPause(draft), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer.current);
  }, [draft, equal, submitted]);

  function reset() {
    clearTimeout(timer.current);
    setDraft(value);
    setSubmitted(value);
  }

  return { draft, setDraft, submit, reset };
}

export function useLocalSearch() {
  const [query, setQuery] = useState('');
  const { draft, setDraft, submit } = useSearchDraft(query, setQuery);
  return {
    query,
    draft,
    setDraft,
    clearSearch: () => {
      setDraft('');
      submit('');
    },
  };
}
