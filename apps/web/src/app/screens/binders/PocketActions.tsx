import {
  formatDexNumber,
  pokemonDisplayName,
  type FrameType,
  type BinderRotation,
  RARITY_LABELS,
  regionForDex,
} from '@pokedex/shared';
import type { ReactElement } from 'react';
import type { BinderSlotView } from '../../api/queries/binders';
import { CardFrame, type CardFrameCard, type CardFrameState } from '../../cards/CardFrame';
import { RARITY_VISUALS } from '../../cards/rarity-visuals';
import { ActionBar, type ActionBarItem } from '../../ui/ActionBar';
import { Icon } from '../../ui/icons';
import { Sheet } from '../../ui/Sheet';
import { isTarget, pocketState } from './model';

export type PocketActionKey =
  | 'rotate'
  | 'ordered'
  | 'received'
  | 'view'
  | 'find'
  | 'move'
  | 'copy-target'
  | 'paste-target'
  | 'change'
  | 'insert'
  | 'reserve'
  | 'paste'
  | 'bookmark'
  | 'move-card'
  | 'remove';

/** Which actions a pocket offers, in the board's order. A read-only (archived) binder
 * can still view cards, copy targets and bookmark pockets. */
export function pocketActionItems({
  slot,
  editable,
  hasCard,
  hasClipboard,
  on,
}: {
  slot: BinderSlotView;
  editable: boolean;
  hasCard: boolean;
  hasClipboard: boolean;
  on: Record<
    Exclude<PocketActionKey, 'ordered' | 'received' | 'rotate' | 'copy-target' | 'paste-target'>,
    () => void
  > &
    Partial<Record<'ordered' | 'received' | 'rotate' | 'copy-target' | 'paste-target', () => void>>;
}): ActionBarItem[] {
  const state = pocketState(slot);
  const target = isTarget(slot);
  const items: ActionBarItem[] = [];
  if (hasCard) items.push({ key: 'view', label: 'View card', icon: 'eye', onSelect: on.view });
  if (editable && hasCard && on.rotate)
    items.push({ key: 'rotate', label: 'Rotate display', icon: 'sync', onSelect: on.rotate });
  if (editable && target && slot.orderedCardId && on.received)
    items.push({ key: 'received', label: 'Mark received', icon: 'plus', onSelect: on.received });
  if (editable && target && slot.assignedCardId && !slot.orderedCardId && on.ordered)
    items.push({ key: 'ordered', label: 'Mark ordered', icon: 'sync', onSelect: on.ordered });
  if (editable && target)
    items.push({ key: 'find', label: 'Find cards', icon: 'magnifier', onSelect: on.find });
  if (editable && state !== 'empty')
    items.push({ key: 'move', label: 'Move', icon: 'move', shortcut: 'M', onSelect: on.move });
  if (on['copy-target'])
    items.push({
      key: 'copy-target',
      label: 'Copy',
      icon: 'copy',
      shortcut: '⌘C',
      keyShortcuts: 'Meta+C Control+C',
      onSelect: on['copy-target'],
    });
  if (editable && on['paste-target'])
    items.push({
      key: 'paste-target',
      label: 'Paste target',
      icon: 'paste-target',
      shortcut: '⌘V',
      keyShortcuts: 'Meta+V Control+V',
      onSelect: on['paste-target'],
    });
  if (editable && target)
    items.push({ key: 'change', label: 'Change target', icon: 'swap', onSelect: on.change });
  if (editable)
    items.push({
      key: 'insert',
      label: state === 'empty' ? 'Insert targets here' : 'Insert / shift',
      icon: 'insert',
      onSelect: on.insert,
    });
  if (editable && state === 'empty')
    items.push({ key: 'reserve', label: 'Reserve sleeve', icon: 'plus', onSelect: on.reserve });
  if (editable && hasClipboard)
    items.push({ key: 'paste', label: 'Paste here', icon: 'paste', onSelect: on.paste });
  items.push({ key: 'bookmark', label: 'Bookmark', icon: 'bookmark', onSelect: on.bookmark });
  if (editable && target && slot.assignedCardId)
    items.push({ key: 'move-card', label: 'Move card', icon: 'move', onSelect: on['move-card'] });
  if (editable && (target || state === 'reserved'))
    items.push({
      key: 'remove',
      label: state === 'reserved' ? 'Unreserve' : 'Remove',
      icon: 'bin',
      tone: 'danger',
      onSelect: on.remove,
    });
  return items;
}

export interface PocketSummary {
  imageUrl: string | null;
  faded: boolean;
  title: string;
  where: string;
  status: string;
  /** The card (or the ANY frame for an any-printing target) the phone sheet shows. */
  frame?: { card: CardFrameCard; variant: 'card' | 'any'; state: CardFrameState } | null;
  palette?: Record<FrameType, string>;
  rotation?: BinderRotation;
}

/** The phone sheet's header: the card itself and everything a small pocket can't
 * show (name, #dex, region, rarity, set and number), then where it sits. */
function PocketSheetHeader({ summary }: { summary: PocketSummary }): ReactElement {
  const frame = summary.frame;
  const card = frame?.card;
  const region = card?.pokedexNumber ? regionForDex(card.pokedexNumber) : null;
  const rarity = card?.rarityKey ? RARITY_VISUALS[card.rarityKey] : null;
  const rarityName = card?.rarityKey ? RARITY_LABELS[card.rarityKey] : null;
  const code = card ? [card.setCode, card.number].filter(Boolean).join(' · ') : '';
  return (
    <div className="pocket-sheet-card">
      {frame ? (
        <span className="pocket-sheet-thumb">
          <CardFrame
            card={frame.card}
            state={frame.state}
            variant={frame.variant}
            palette={summary.palette}
            rotation={summary.rotation}
          />
        </span>
      ) : null}
      <div className="pocket-sheet-info">
        <strong className="pocket-sheet-name">
          {pokemonDisplayName(card?.name ?? summary.title)}
        </strong>
        {card?.pokedexNumber ? (
          <span>
            {formatDexNumber(card.pokedexNumber)}
            {region ? ` · ${region}` : ''}
          </span>
        ) : null}
        {frame?.variant === 'any' ? (
          <span>Any printing</span>
        ) : rarityName || code ? (
          <span>
            {rarity ? (
              <span className="pocket-sheet-rarity" aria-hidden="true">
                {rarity.icon}
              </span>
            ) : null}
            {[rarityName, code].filter(Boolean).join(' · ')}
          </span>
        ) : null}
        <span className="pocket-sheet-where">
          {summary.where} · {summary.status}
        </span>
      </div>
    </div>
  );
}

/** The selected pocket's actions: a floating bar under the binder on desktop, a bottom
 * sheet on phone. Same items, same order, same icons in both. */
export function PocketActions({
  summary,
  items,
  phone,
  onClose,
}: {
  summary: PocketSummary;
  items: ActionBarItem[];
  phone: boolean;
  onClose: () => void;
}): ReactElement {
  if (phone)
    return (
      <Sheet
        open
        className="binder-scope"
        onClose={onClose}
        title={summary.title}
        header={<PocketSheetHeader summary={summary} />}
      >
        {/* Every action shows at once, two to a row: the sheet has the room, and a
            "More" fold would hide half the choices behind one more tap. */}
        <div className="pocket-sheet-actions binder-panel">
          <ActionBar items={items} maxVisible={items.length} />
        </div>
      </Sheet>
    );
  return (
    <div className="pocket-actions" role="toolbar" aria-label="Pocket actions">
      {summary.imageUrl ? (
        <img
          // Keyed by URL so a thumb hidden after a failed load comes back for the next card.
          key={summary.imageUrl}
          className="pocket-actions-thumb"
          src={summary.imageUrl}
          alt=""
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
          style={{ opacity: summary.faded ? 0.45 : 1 }}
        />
      ) : null}
      <span className="pocket-actions-text">
        <span className="pocket-actions-title">{summary.title}</span>
        <span className="pocket-actions-where">
          {summary.where} · {summary.status}
        </span>
      </span>
      <ActionBar items={items} maxVisible={items.length} tooltips />
      <button
        type="button"
        className="pocket-actions-close"
        aria-label="Close"
        title="Close"
        onClick={onClose}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}
