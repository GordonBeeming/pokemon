import { useSearchDraft } from '../../ui/useSearchDraft';
import type { ReactElement } from 'react';

/** "Find in this binder": the search field. The query lives in the URL (`q`), so it
 * survives reload and is naturally empty in any other binder; while it is set, the
 * binder shows its matches as a card grid (BinderSearchResults) instead of its pages. */
export function SpaceSearch({
  query,
  pending,
  onQueryChange,
}: {
  query: string;
  pending: boolean;
  onQueryChange: (query: string) => void;
}): ReactElement {
  const { draft, setDraft, submit } = useSearchDraft(query, onQueryChange);

  return (
    <div className="space-search">
      <label className="sr-only" htmlFor="binder-space-search">
        Find in this binder
      </label>
      <input
        id="binder-space-search"
        type="search"
        maxLength={120}
        placeholder="Find in this binder"
        value={draft}
        disabled={pending}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && draft) {
            event.preventDefault();
            setDraft('');
            submit('');
          }
        }}
      />
    </div>
  );
}
