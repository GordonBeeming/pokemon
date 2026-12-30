import {
  DEFAULT_FRAME_PALETTE,
  type BinderRotation,
  formatDexNumber,
  pokemonDisplayName,
  type FrameType,
  RARITY_LABELS,
  type RarityKey,
  regionForDex,
} from '@pokedex/shared';
import { useState, type CSSProperties, type ReactElement } from 'react';
import { artImageSrc } from './art-url';
import { bestTextColor, contrastWithDark, contrastWithWhite, mix } from './color';
import { useShowPrices } from './PriceVisibility';
import { RARITY_VISUALS, rarityToneColour } from './rarity-visuals';
import './CardFrame.css';

// Cards with no computed frame type (custom/manual cards, category 'special') get a
// neutral that isn't the special-energy token, so the two "no strong colour" cases
// stay visually distinct.
const NEUTRAL_FRAME_COLOR = '#94a3b8';
// The board's own missing-art fill (independent of any frame colour) — used with
// frame=false, where there's no coloured chrome around the art to tie a tint to.
const NEUTRAL_PLACEHOLDER_BG = '#e2e8f0';
// A printed card's width over its height; the art box is always this shape.
const ART_RATIO = 245 / 337;

export interface CardFrameCard {
  id: string;
  name: string;
  frameType: FrameType | null;
  setCode: string | null;
  number: string | null;
  rarityKey: RarityKey | null;
  pokedexNumber: number | null;
  imageUrl: string | null;
  /** The market estimate in A$, shown bottom right; absent or null shows nothing. */
  priceAud?: number | null;
}

/** "~A$12", or "~A$0.40" under a dollar where rounding would say nothing. */
export function formatFramePrice(amountAud: number): string {
  const digits = amountAud < 1 ? 2 : 0;
  return `~A$${new Intl.NumberFormat('en-AU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amountAud)}`;
}

export type CardFrameState = 'owned' | 'placed' | 'unowned' | 'ordered';

export interface CardFrameProps {
  card: CardFrameCard;
  /** Owned vs not owned is the whole story a frame tells (solid vs pale dashed); the
   * copy count lives only in the card inspector. */
  state: CardFrameState;
  /** 'any' renders a binder pocket that takes any card of something (a Pokémon, a set, an
   * illustrator, a trainer, an energy): its name with an "Any" pill, no set/number/rarity.
   * The top row shows the Pokémon's #dex and region, or `card.setCode` as a short label. */
  variant?: 'card' | 'any';
  /** false renders raw art only (still at the 245:337 aspect ratio) with no chrome. */
  frame?: boolean;
  size?: number | string;
  /** Route destinations supply a typed router link. Local actions remain buttons. */
  renderLink?: (props: {
    className: string;
    style: CSSProperties;
    'aria-label': string;
    children: ReactElement;
  }) => ReactElement;
  onView?: () => void;
  selected?: boolean;
  /** The card inspector always shows full colour, even for a card that isn't owned. */
  forceSolid?: boolean;
  /** Placement can fade artwork independently of the ownership label and frame. */
  dimArt?: boolean;
  /** A fully-resolved palette (DEFAULT_FRAME_PALETTE merged with the owner's overrides). */
  palette?: Record<FrameType, string>;
  className?: string;
  /** Clockwise art rotation inside a binder pocket; metadata remains upright. */
  rotation?: BinderRotation;
}

export function CardFrame({
  card,
  state,
  variant = 'card',
  frame = true,
  size = '100%',
  renderLink,
  onView,
  selected = false,
  forceSolid = false,
  dimArt,
  palette = DEFAULT_FRAME_PALETTE,
  className = '',
  rotation = 0,
}: CardFrameProps): ReactElement {
  const solid = card.frameType ? palette[card.frameType] : NEUTRAL_FRAME_COLOR;
  const light = mix(solid, '#ffffff', 0.88);
  // A pale frame colour (the special-energy neutral, or a light custom override)
  // reads better with dark text even in its "owned" solid state.
  const lightFrame = contrastWithWhite(solid) < 4.5 && contrastWithDark(solid) >= 4.5;
  const onSolid = lightFrame ? '#0f172a' : '#ffffff';
  const ink = lightFrame ? '#334155' : mix(solid, '#000000', 0.25);

  // The art URL is lazy: the server hands one out before it knows whether the
  // provider has a scan (brand-new sets often don't yet), so a failed load falls
  // back to the named placeholder instead of the browser's broken-image icon.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const source = artImageSrc(card.imageUrl);
  const imageUrl = variant === 'card' && source && source !== failedUrl ? source : null;
  // Scans aren't all exactly 245:337. The art box keeps that shape so every frame
  // lays out the same, and the picture is sized to its own shape inside it (never
  // cropped or squished) so the rounded corners land on the card, not on the
  // letterbox around it.
  const [fit, setFit] = useState<{ url: string; width: number; height: number } | null>(null);
  const swapped = rotation === 90 || rotation === 270;
  const fitAlong =
    fit && fit.url === imageUrl
      ? (swapped ? fit.height / fit.width : fit.width / fit.height) >= ART_RATIO
        ? 'width'
        : 'height'
      : undefined;

  const isSolid = forceSolid || state !== 'unowned';
  const artOpacity = (dimArt ?? !isSolid) ? 0.45 : 1;
  const textColor = isSolid ? onSolid : ink;
  const region = card.pokedexNumber ? regionForDex(card.pokedexNumber) : null;
  const rarity = card.rarityKey ? RARITY_VISUALS[card.rarityKey] : null;
  const rarityName = card.rarityKey ? RARITY_LABELS[card.rarityKey] : null;
  const rarityColor = rarity ? rarityToneColour(rarity.tone, isSolid, textColor) : textColor;

  const codeNum = variant === 'any' ? '' : [card.setCode, card.number].filter(Boolean).join(' · ');

  const ariaLabel = [
    pokemonDisplayName(card.name),
    variant === 'any' ? 'any printing' : codeNum || null,
    card.pokedexNumber ? `Pokédex ${formatDexNumber(card.pokedexNumber)}` : null,
    rarityName,
    state === 'ordered' ? 'ordered, awaiting arrival' : state === 'unowned' ? 'not owned' : 'owned',
  ]
    .filter(Boolean)
    .join(', ');

  // A missing-art placeholder is tinted by the frame colour when a frame is drawn
  // around it, but frame=false has no coloured chrome to tie a tint to — it gets the
  // same neutral fill the CardFrames board uses. Either way the text colour is
  // chosen against *this* background, not borrowed from the frame's own text colour,
  // which was computed against the (usually much more saturated) frame fill.
  const placeholderBg = frame ? light : NEUTRAL_PLACEHOLDER_BG;
  const placeholderTextColor = bestTextColor(placeholderBg);

  const art = imageUrl ? (
    <span className="card-frame-art-box">
      <img
        className="card-frame-art"
        loading="lazy"
        decoding="async"
        src={imageUrl}
        alt=""
        data-fit={fitAlong}
        data-rotation={rotation || undefined}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0)
            setFit({
              url: imageUrl,
              width: naturalWidth,
              height: naturalHeight,
            });
        }}
        onError={() => setFailedUrl(imageUrl)}
        style={{ opacity: artOpacity }}
      />
    </span>
  ) : (
    <div
      className="card-frame-art card-frame-art-placeholder"
      style={{
        background: placeholderBg,
        color: placeholderTextColor,
        // An any-card pocket is words, not a picture: the pale dashed frame already says
        // "not filled", and fading the words too left them hard to read.
        opacity: variant === 'any' ? 1 : artOpacity,
      }}
    >
      <span>{pokemonDisplayName(card.name)}</span>
      {variant === 'any' ? <span className="card-frame-any-pill">Any</span> : null}
    </div>
  );

  const showPrices = useShowPrices();
  const content = !frame ? (
    art
  ) : (
    <>
      <span className="card-frame-row">
        <span className="card-frame-dex">
          {card.pokedexNumber ? formatDexNumber(card.pokedexNumber) : ''}
        </span>
        <span className="card-frame-region">
          {region ?? (variant === 'any' ? (card.setCode ?? '') : '')}
        </span>
      </span>
      {art}
      <span className="card-frame-row">
        <span className="card-frame-code">
          {variant === 'card' && rarity ? (
            <span className="card-frame-rarity" style={{ color: rarityColor }} aria-hidden="true">
              {rarity.icon}
            </span>
          ) : null}
          {variant === 'any' ? null : (
            <span className="card-frame-codenum">
              <span>
                {card.setCode}
                <span className="card-frame-dot">·</span>
              </span>
              <span>{card.number}</span>
            </span>
          )}
        </span>
        {showPrices &&
        variant === 'card' &&
        card.priceAud !== undefined &&
        card.priceAud !== null ? (
          <span className="card-frame-price" title="Market estimate">
            {formatFramePrice(card.priceAud)}
          </span>
        ) : null}
      </span>
    </>
  );

  const style: CSSProperties = frame
    ? {
        width: size,
        background: isSolid ? solid : light,
        borderColor: solid,
        borderStyle: isSolid ? 'solid' : 'dashed',
        color: textColor,
      }
    : { width: size };

  const classes = [
    'card-frame',
    frame ? '' : 'card-frame-raw',
    selected ? 'card-frame-selected' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const face = (
    <>
      {content}
      {state === 'ordered' ? <span className="card-frame-order-badge">Ordered</span> : null}
    </>
  );
  if (renderLink)
    return renderLink({ className: classes, style, 'aria-label': ariaLabel, children: face });

  // A card with no onView is display-only (e.g. a filled binder pocket rendered for
  // print/export); it shouldn't sit in the tab order or read as a button.
  if (!onView)
    return (
      <div className={classes} style={style} aria-label={ariaLabel} role="img">
        {face}
      </div>
    );

  return (
    <button
      type="button"
      className={classes}
      style={style}
      onClick={onView}
      aria-label={ariaLabel}
      aria-pressed={selected}
    >
      {face}
    </button>
  );
}
