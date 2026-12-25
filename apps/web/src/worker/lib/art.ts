import { createHash, type Hash } from 'node:crypto';
import { FAN_ART_IMAGE_MAX_BYTES } from '@pokedex/shared';
import { nowSeconds } from './db';
import { officialPokemonArtUrl, tcgdexArtImageBase, tcgplayerProductId } from './tcgdex-art-image';
import { ApplicationError, describeError, logWarn } from './log';

const MAX_ART_BYTES = 15 * 1024 * 1024;
const ORPHAN_GRACE_SECONDS = 60 * 60;

export type ArtVariant = 'high' | 'low';

interface UploadTokenRow {
  owner_id: string;
  card_id: string;
  variant: ArtVariant;
  expected_sha256: string;
  expected_version: number;
  max_bytes: number;
  expires_at: number;
  consumed_at: number | null;
  committed_object_key: string | null;
}

export interface ArtUploadRequest {
  cardId: string;
  variant: ArtVariant;
  sha256: string;
  maxBytes: number;
  onlyIfMissing?: boolean;
}

export interface ArtUploadTicket extends ArtUploadRequest {
  token: string;
  ticketId: string;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value: BufferSource): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', value)));
}

function ascii(value: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...value.slice(start, start + length));
}

export function isWebp(value: Uint8Array): boolean {
  if (value.byteLength < 20 || ascii(value, 0, 4) !== 'RIFF' || ascii(value, 8, 4) !== 'WEBP')
    return false;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  if (view.getUint32(4, true) !== value.byteLength - 8) return false;
  let offset = 12;
  let imageChunk = false;
  while (offset + 8 <= value.byteLength) {
    const kind = ascii(value, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const next = offset + 8 + length + (length % 2);
    if (next > value.byteLength) return false;
    if (kind === 'VP8 ' || kind === 'VP8L' || kind === 'VP8X' || kind === 'ANMF') imageChunk = true;
    offset = next;
  }
  return imageChunk && offset === value.byteLength;
}

export function artObjectKey(cardId: string, variant: ArtVariant, checksum: string): string {
  if (!/^[a-f0-9]{64}$/u.test(checksum)) throw new ApplicationError('invalid_art_checksum', 400);
  return `cards/${encodeURIComponent(cardId)}/${variant}/${checksum}.webp`;
}

// The TCGplayer fallback's images are JPEGs, not WebP, so they get their own
// key shape rather than being force-fit into artObjectKey's `.webp` suffix.
export function tcgplayerArtObjectKey(
  cardId: string,
  variant: ArtVariant,
  checksum: string,
): string {
  if (!/^[a-f0-9]{64}$/u.test(checksum)) throw new ApplicationError('invalid_art_checksum', 400);
  return `cards/${encodeURIComponent(cardId)}/${variant}/${checksum}.jpg`;
}

export function isJpeg(value: Uint8Array): boolean {
  return value.byteLength > 3 && value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff;
}

function officialArtObjectKey(cardId: string, variant: ArtVariant, checksum: string): string {
  if (!/^[a-f0-9]{64}$/u.test(checksum)) throw new ApplicationError('invalid_art_checksum', 400);
  return `cards/${encodeURIComponent(cardId)}/${variant}/${checksum}.png`;
}

export function isPng(value: Uint8Array): boolean {
  if (
    value.byteLength < 33 ||
    ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => value[index] === byte)
  )
    return false;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  let offset = 8;
  let imageData = false;
  while (offset + 12 <= value.byteLength) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > value.byteLength) return false;
    const kind = ascii(value, offset + 4, 4);
    if (offset === 8) {
      if (kind !== 'IHDR' || length !== 13 || !view.getUint32(16) || !view.getUint32(20))
        return false;
    } else if (kind === 'IHDR') return false;
    if (kind === 'IDAT' && length > 0) imageData = true;
    if (kind === 'IEND') return length === 0 && imageData && end === value.byteLength;
    offset = end;
  }
  return false;
}

async function hashToken(token: string): Promise<string> {
  return sha256(new TextEncoder().encode(token));
}

function ticketId(tokenHash: string): string {
  return tokenHash.slice(0, 24);
}

class WebpStreamValidator {
  private readonly header = new Uint8Array(12);
  private readonly chunkHeader = new Uint8Array(8);
  private headerBytes = 0;
  private chunkHeaderBytes = 0;
  private chunkRemaining = 0;
  private position = 0;
  private imageChunk = false;
  private readonly hash: Hash = createHash('sha256');

  constructor(
    private readonly expectedBytes: number,
    private readonly expectedSha256: string,
  ) {}

  write(value: Uint8Array): void {
    this.hash.update(value);
    let offset = 0;
    while (offset < value.byteLength) {
      if (this.headerBytes < this.header.byteLength) {
        const length = Math.min(
          this.header.byteLength - this.headerBytes,
          value.byteLength - offset,
        );
        this.header.set(value.subarray(offset, offset + length), this.headerBytes);
        this.headerBytes += length;
        offset += length;
        this.position += length;
        if (this.headerBytes === this.header.byteLength) {
          const view = new DataView(this.header.buffer);
          if (
            ascii(this.header, 0, 4) !== 'RIFF' ||
            ascii(this.header, 8, 4) !== 'WEBP' ||
            view.getUint32(4, true) !== this.expectedBytes - 8
          )
            throw new ApplicationError('art_upload_not_webp', 400);
        }
        continue;
      }
      if (this.chunkRemaining > 0) {
        const length = Math.min(this.chunkRemaining, value.byteLength - offset);
        this.chunkRemaining -= length;
        offset += length;
        this.position += length;
        continue;
      }
      const length = Math.min(
        this.chunkHeader.byteLength - this.chunkHeaderBytes,
        value.byteLength - offset,
      );
      this.chunkHeader.set(value.subarray(offset, offset + length), this.chunkHeaderBytes);
      this.chunkHeaderBytes += length;
      offset += length;
      this.position += length;
      if (this.chunkHeaderBytes === this.chunkHeader.byteLength) {
        const kind = ascii(this.chunkHeader, 0, 4);
        const size = new DataView(this.chunkHeader.buffer).getUint32(4, true);
        this.chunkRemaining = size + (size % 2);
        if (this.position + this.chunkRemaining > this.expectedBytes)
          throw new ApplicationError('art_upload_not_webp', 400);
        if (kind === 'VP8 ' || kind === 'VP8L' || kind === 'VP8X' || kind === 'ANMF')
          this.imageChunk = true;
        this.chunkHeaderBytes = 0;
      }
    }
  }

  finish(): void {
    if (
      this.position !== this.expectedBytes ||
      this.headerBytes !== this.header.byteLength ||
      this.chunkHeaderBytes !== 0 ||
      this.chunkRemaining !== 0 ||
      !this.imageChunk
    )
      throw new ApplicationError('art_upload_not_webp', 400);
    if (this.hash.digest('hex') !== this.expectedSha256)
      throw new ApplicationError('art_upload_checksum_mismatch', 400);
  }
}

export function validatingWebpStream(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
  expectedSha256: string,
) {
  const validator = new WebpStreamValidator(expectedBytes, expectedSha256);
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        validator.write(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        validator.finish();
      },
    }),
  );
}

export async function propagateUploadFailure(
  putError: unknown,
  writeBody: Promise<void>,
): Promise<never> {
  try {
    await writeBody;
  } catch (bodyError) {
    if (bodyError instanceof ApplicationError) {
      bodyError.cause = putError;
      throw bodyError;
    }
    throw new AggregateError([putError, bodyError], 'R2 upload and request body both failed');
  }
  throw putError;
}

async function recordOrphan(db: D1Database, objectKey: string, reason: string): Promise<void> {
  await db
    .prepare(
      'INSERT INTO art_orphans (object_key, reason, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(object_key) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at',
    )
    .bind(objectKey, reason, nowSeconds())
    .run();
}

export async function cleanupArtOrphans(
  db: D1Database,
  art: R2Bucket,
  cutoff = nowSeconds() - ORPHAN_GRACE_SECONDS,
  limit = 25,
): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT object_key FROM art_orphans o WHERE o.created_at <= ?1
         AND (o.reason <> 'fan_art_staged' OR o.created_at <= ?3)
         AND NOT EXISTS (SELECT 1 FROM art_manifest m WHERE m.object_key = o.object_key)
       ORDER BY o.created_at LIMIT ?2`,
    )
    .bind(cutoff, limit, nowSeconds() - ORPHAN_GRACE_SECONDS)
    .all<{ object_key: string }>();
  let deleted = 0;
  for (const row of rows.results) {
    try {
      await art.delete(row.object_key);
      await db.prepare('DELETE FROM art_orphans WHERE object_key = ?1').bind(row.object_key).run();
      deleted += 1;
    } catch (error) {
      logWarn({
        evt: 'art.orphan_cleanup_failed',
        objectKey: row.object_key,
        err: describeError(error),
      });
    }
  }
  return deleted;
}

export async function createArtUploadToken(
  db: D1Database,
  ownerId: string,
  cardId: string,
  variant: ArtVariant,
  expectedSha256: string,
  maxBytes: number,
  onlyIfMissing = false,
): Promise<ArtUploadTicket> {
  const tickets = await createArtUploadTokens(db, ownerId, [
    { cardId, variant, sha256: expectedSha256, maxBytes, onlyIfMissing },
  ]);
  const ticket = tickets.at(0);
  if (!ticket) throw new ApplicationError('invalid_art_upload_request', 400);
  return ticket;
}

export async function createArtUploadTokens(
  db: D1Database,
  ownerId: string,
  requests: ArtUploadRequest[],
): Promise<ArtUploadTicket[]> {
  if (
    requests.length < 1 ||
    requests.length > 100 ||
    requests.some(
      (request) =>
        !request.cardId ||
        !/^[a-f0-9]{64}$/u.test(request.sha256) ||
        request.maxBytes < 1 ||
        request.maxBytes > MAX_ART_BYTES,
    ) ||
    new Set(requests.map((request) => `${request.cardId}\u0000${request.variant}`)).size !==
      requests.length
  )
    throw new ApplicationError('invalid_art_upload_request', 400);
  const requested = JSON.stringify(requests);
  const versions = await db
    .prepare(
      `SELECT CAST(input.key AS INTEGER) AS request_index,
        COALESCE(manifest.version, 0) + 1 AS expected_version
       FROM json_each(?1) input
       JOIN catalogue_cards card ON card.id = json_extract(input.value, '$.cardId')
         AND (card.owner_id IS NULL OR card.owner_id = ?2)
       LEFT JOIN art_manifest manifest
         ON manifest.card_id = card.id
         AND manifest.variant = json_extract(input.value, '$.variant')
       ORDER BY CAST(input.key AS INTEGER)`,
    )
    .bind(requested, ownerId)
    .all<{ request_index: number; expected_version: number }>();
  if (versions.results.length !== requests.length)
    throw new ApplicationError('card_not_found', 404);
  const now = nowSeconds();
  const tickets = await Promise.all(
    requests.map(
      async (
        request,
        index,
      ): Promise<ArtUploadTicket & { tokenHash: string; expectedVersion: number }> => {
        const version = versions.results[index];
        if (!version || version.request_index !== index)
          throw new ApplicationError('invalid_art_upload_request', 400);
        if (request.onlyIfMissing && version.expected_version !== 1)
          throw new ApplicationError('art_already_exists', 409);
        const token = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '');
        const tokenHash = await hashToken(token);
        return {
          ...request,
          token,
          tokenHash,
          ticketId: ticketId(tokenHash),
          expectedVersion: version.expected_version,
        };
      },
    ),
  );
  await db
    .prepare(
      `INSERT INTO art_upload_tokens
        (token_hash, owner_id, card_id, variant, expected_sha256, expected_version,
         max_bytes, expires_at, created_at)
       SELECT json_extract(value, '$.tokenHash'), ?1, json_extract(value, '$.cardId'),
         json_extract(value, '$.variant'), json_extract(value, '$.sha256'),
         json_extract(value, '$.expectedVersion'), json_extract(value, '$.maxBytes'), ?2, ?3
       FROM json_each(?4)`,
    )
    .bind(ownerId, now + 900, now, JSON.stringify(tickets))
    .run();
  return tickets.map(({ tokenHash: ignoredHash, expectedVersion: ignoredVersion, ...ticket }) => {
    void ignoredHash;
    void ignoredVersion;
    return ticket;
  });
}

interface ActiveUploadClaim {
  tokenHash: string;
  upload: UploadTokenRow;
  claimedAt: number;
  objectKey: string;
}

type UploadClaim =
  | {
      replayed: true;
      result: { cardId: string; variant: ArtVariant; objectKey: string; replayed: true };
    }
  | { replayed: false; claim: ActiveUploadClaim };

async function claimUpload(
  db: D1Database,
  token: string,
  suppliedTicketId: string,
): Promise<UploadClaim> {
  const tokenHash = await hashToken(token);
  if (ticketId(tokenHash) !== suppliedTicketId && token !== suppliedTicketId)
    throw new ApplicationError('art_upload_token_invalid', 400);
  // Ownership is checked again at redemption, not only at issue, so a ticket
  // that was issued for someone else's custom card can never write its art,
  // and a ticket outstanding when its holder was disabled stops working.
  const upload = await db
    .prepare(
      `SELECT token.owner_id, token.card_id, token.variant, token.expected_sha256,
        token.expected_version, token.max_bytes, token.expires_at, token.consumed_at,
        CASE WHEN manifest.sha256 = token.expected_sha256
          AND manifest.version >= token.expected_version THEN manifest.object_key END
          AS committed_object_key
       FROM art_upload_tokens token
       LEFT JOIN art_manifest manifest
         ON manifest.card_id = token.card_id AND manifest.variant = token.variant
       JOIN users holder ON holder.id = token.owner_id AND holder.disabled_at IS NULL
       WHERE token.token_hash = ?1 AND EXISTS (
         SELECT 1 FROM catalogue_cards card WHERE card.id = token.card_id
           AND (card.owner_id IS NULL OR card.owner_id = token.owner_id)
       )`,
    )
    .bind(tokenHash)
    .first<UploadTokenRow>();
  if (!upload) throw new ApplicationError('art_upload_token_invalid', 400);
  if (upload.committed_object_key)
    return {
      replayed: true,
      result: {
        cardId: upload.card_id,
        variant: upload.variant,
        objectKey: upload.committed_object_key,
        replayed: true,
      },
    };
  const claimedAt = nowSeconds();
  if (upload.expires_at <= claimedAt) throw new ApplicationError('art_upload_token_invalid', 400);
  const claimed = await db
    .prepare(
      `UPDATE art_upload_tokens SET consumed_at = ?1
       WHERE token_hash = ?2 AND expires_at > ?1
         AND (consumed_at IS NULL OR consumed_at <= ?3)`,
    )
    .bind(claimedAt, tokenHash, claimedAt - 120)
    .run();
  if (claimed.meta.changes !== 1) throw new ApplicationError('art_upload_in_progress', 409);
  return {
    replayed: false,
    claim: {
      tokenHash,
      upload,
      claimedAt,
      objectKey: artObjectKey(upload.card_id, upload.variant, upload.expected_sha256),
    },
  };
}

async function commitUploadManifest(
  db: D1Database,
  claim: ActiveUploadClaim,
  object: R2Object,
): Promise<string | null> {
  const previous = await db
    .prepare('SELECT object_key FROM art_manifest WHERE card_id = ?1 AND variant = ?2')
    .bind(claim.upload.card_id, claim.upload.variant)
    .first<{ object_key: string }>();
  const manifest = await db
    .prepare(
      `INSERT INTO art_manifest (card_id, variant, object_key, sha256, bytes, version, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(card_id, variant) DO UPDATE SET object_key = excluded.object_key,
         sha256 = excluded.sha256, bytes = excluded.bytes, version = excluded.version,
         updated_at = excluded.updated_at WHERE art_manifest.version < excluded.version`,
    )
    .bind(
      claim.upload.card_id,
      claim.upload.variant,
      claim.objectKey,
      claim.upload.expected_sha256,
      object.size,
      claim.upload.expected_version,
      nowSeconds(),
    )
    .run();
  if (manifest.meta.changes < 1) {
    await recordOrphan(db, claim.objectKey, 'manifest_version_conflict');
    throw new ApplicationError('art_upload_version_conflict', 409);
  }
  return previous?.object_key ?? null;
}

async function releaseUploadClaim(db: D1Database, claim: ActiveUploadClaim): Promise<void> {
  await Promise.all([
    recordOrphan(db, claim.objectKey, 'upload_failed'),
    db
      .prepare(
        'UPDATE art_upload_tokens SET consumed_at = NULL WHERE token_hash = ?1 AND consumed_at = ?2',
      )
      .bind(claim.tokenHash, claim.claimedAt)
      .run(),
  ]);
}

export async function uploadArt(
  db: D1Database,
  art: R2Bucket,
  token: string,
  suppliedTicketId: string,
  request: Request,
): Promise<{ cardId: string; variant: ArtVariant; objectKey: string; replayed: boolean }> {
  const claimed = await claimUpload(db, token, suppliedTicketId);
  if (claimed.replayed) return claimed.result;
  const claim = claimed.claim;
  let committed = false;
  try {
    const declaredLength = Number(request.headers.get('content-length'));
    if (
      !request.body ||
      !Number.isInteger(declaredLength) ||
      declaredLength < 1 ||
      declaredLength > claim.upload.max_bytes
    )
      throw new ApplicationError('art_upload_size_invalid', 413);
    const fixedLength = new FixedLengthStream(declaredLength);
    const writeBody = validatingWebpStream(
      request.body,
      declaredLength,
      claim.upload.expected_sha256,
    ).pipeTo(fixedLength.writable);
    let object: R2Object;
    try {
      object = await art.put(claim.objectKey, fixedLength.readable, {
        httpMetadata: {
          contentType: 'image/webp',
          cacheControl: 'public, max-age=31536000, immutable',
        },
        customMetadata: {
          cardId: claim.upload.card_id,
          variant: claim.upload.variant,
          sha256: claim.upload.expected_sha256,
          version: String(claim.upload.expected_version),
        },
        sha256: claim.upload.expected_sha256,
      });
    } catch (putError) {
      return propagateUploadFailure(putError, writeBody);
    }
    await writeBody;
    if (object.size !== declaredLength) throw new ApplicationError('art_upload_size_invalid', 400);
    const previousObjectKey = await commitUploadManifest(db, claim, object);
    committed = true;
    if (previousObjectKey && previousObjectKey !== claim.objectKey)
      await recordOrphan(db, previousObjectKey, 'manifest_superseded');
    await cleanupArtOrphans(db, art);
    return {
      cardId: claim.upload.card_id,
      variant: claim.upload.variant,
      objectKey: claim.objectKey,
      replayed: false,
    };
  } catch (error) {
    if (!committed) {
      await releaseUploadClaim(db, claim);
      await cleanupArtOrphans(db, art, nowSeconds());
    }
    throw error;
  }
}

// The source row is the publication marker used by backup and restore.
const sharedFanArt = `
  SELECT 1 FROM catalogue_cards card
  JOIN card_sources source ON source.card_id = card.id
    AND source.provider = 'fan-art' AND source.active = 1
    AND source.source_id = card.id AND source.language = card.language
  WHERE card.id = ?1 AND card.owner_id IS NULL AND card.is_custom = 1 AND card.is_active = 1
`;

export async function replaceSharedFanArt(
  db: D1Database,
  art: R2Bucket,
  cardId: string,
  actorId: string,
  images: Record<ArtVariant, Uint8Array<ArrayBuffer>>,
): Promise<{ changed: boolean }> {
  const previous = await db
    .prepare(
      `SELECT variants.column1 AS variant, manifest.version, manifest.object_key, manifest.sha256
       FROM (VALUES ('high'), ('low')) variants
       LEFT JOIN art_manifest manifest
         ON manifest.variant = variants.column1 AND manifest.card_id = ?1
       WHERE EXISTS (${sharedFanArt})`,
    )
    .bind(cardId)
    .all<{
      variant: ArtVariant;
      version: number | null;
      object_key: string | null;
      sha256: string | null;
    }>();
  if (previous.results.length !== 2) throw new ApplicationError('fan_art_not_found', 404);

  const replacements = await Promise.all(
    previous.results.map(async (row) => {
      const bytes = images[row.variant];
      if (bytes.byteLength > FAN_ART_IMAGE_MAX_BYTES)
        throw new ApplicationError('art_upload_size_invalid', 413);
      if (!isJpeg(bytes) || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
        throw new ApplicationError('invalid_art_image', 400);
      const checksum = await sha256(bytes);
      // A staged upload must never reuse a key that an earlier cleanup can delete.
      const objectKey = tcgplayerArtObjectKey(cardId, row.variant, checksum).replace(
        /\.jpg$/u,
        `-${crypto.randomUUID()}.jpg`,
      );
      return { ...row, bytes, checksum, objectKey };
    }),
  );
  if (replacements.every((row) => row.sha256 === row.checksum)) {
    const existing = await Promise.all(
      replacements.map((row) =>
        row.object_key ? art.head(row.object_key) : Promise.resolve(null),
      ),
    );
    if (existing.every(Boolean)) return { changed: false };
  }

  const staged = replacements.map(({ bytes, ...row }) => ({ ...row, size: bytes.byteLength }));
  const encoded = JSON.stringify(staged);
  const now = nowSeconds();
  // Register the objects first so the existing orphan sweep can recover an interrupted upload.
  await db.batch(
    staged.map((row) =>
      db
        .prepare('INSERT INTO art_orphans (object_key, reason, created_at) VALUES (?1, ?2, ?3)')
        .bind(row.objectKey, 'fan_art_staged', now),
    ),
  );
  await Promise.all(
    replacements.map((row) =>
      art.put(row.objectKey, row.bytes, {
        httpMetadata: { contentType: 'image/jpeg' },
        sha256: row.checksum,
      }),
    ),
  );

  const [manifest] = await db.batch([
    db
      .prepare(
        `WITH incoming AS MATERIALIZED (SELECT value FROM json_each(?2)),
       eligible AS MATERIALIZED (
         SELECT 1 WHERE EXISTS (${sharedFanArt}) AND NOT EXISTS (
           SELECT 1 FROM incoming candidate
           LEFT JOIN art_manifest current ON current.card_id = ?1
             AND current.variant = json_extract(candidate.value, '$.variant')
           WHERE current.version IS NOT json_extract(candidate.value, '$.version')
         )
       )
       INSERT INTO art_manifest (card_id, variant, object_key, sha256, bytes, version, updated_at)
       SELECT ?1, json_extract(value, '$.variant'), json_extract(value, '$.objectKey'),
         json_extract(value, '$.checksum'), json_extract(value, '$.size'),
         COALESCE(json_extract(value, '$.version'), 0) + 1, ?3
       FROM incoming, eligible WHERE 1
       ON CONFLICT(card_id, variant) DO UPDATE SET object_key = excluded.object_key,
         sha256 = excluded.sha256, bytes = excluded.bytes, version = excluded.version,
         updated_at = excluded.updated_at`,
      )
      .bind(cardId, encoded, now),
    db
      .prepare(
        `UPDATE card_sources SET checksum = (
         SELECT sha256 FROM art_manifest WHERE card_id = ?1 AND variant = 'high'
       ), source_updated_at = ?2
       WHERE card_id = ?1 AND source_id = ?1 AND provider = 'fan-art' AND active = 1
         AND language = (SELECT language FROM catalogue_cards WHERE id = ?1) AND changes() = 2`,
      )
      .bind(cardId, now),
    db
      .prepare(
        `INSERT INTO audit (actor, action, target, created_at)
         SELECT ?1, 'catalogue.fan_art.replace', ?2, ?3 WHERE changes() = 1`,
      )
      .bind(actorId, cardId, now),
    db
      .prepare(
        `DELETE FROM art_orphans WHERE object_key IN (
         SELECT json_extract(value, '$.objectKey') FROM json_each(?2)
       ) AND EXISTS (
         SELECT 1 FROM art_manifest WHERE card_id = ?1 AND object_key = art_orphans.object_key
       )`,
      )
      .bind(cardId, encoded),
    db
      .prepare(
        `INSERT OR IGNORE INTO art_orphans (object_key, reason, created_at)
       SELECT json_extract(value, '$.object_key'), 'manifest_superseded', ?2 FROM json_each(?1)
       WHERE json_extract(value, '$.object_key') IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM art_manifest WHERE object_key = json_extract(value, '$.object_key')
         )`,
      )
      .bind(encoded, now),
  ]);
  if (!manifest || manifest.meta.changes < 2)
    throw new ApplicationError('art_upload_version_conflict', 409);
  return { changed: true };
}

function validRangeHeader(value: string | null): boolean {
  return value === null || /^bytes=(?:\d+-\d*|-\d+)$/u.test(value);
}

function normalizedRange(range: R2Range, size: number): { offset: number; length: number } {
  if ('suffix' in range) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? Math.max(0, size - offset) };
}

// A custom card's art is as private as the card: someone else's custom card
// reads exactly like a card that doesn't exist.
async function artVisibleTo(db: D1Database, ownerId: string, cardId: string): Promise<boolean> {
  const hidden = await db
    .prepare(
      'SELECT 1 FROM catalogue_cards WHERE id = ?1 AND owner_id IS NOT NULL AND owner_id <> ?2',
    )
    .bind(cardId, ownerId)
    .first();
  return !hidden;
}

export async function getArtResponse(
  db: D1Database,
  art: R2Bucket,
  ownerId: string,
  cardId: string,
  variant: ArtVariant,
  request: Request,
): Promise<Response | null> {
  if (!(await artVisibleTo(db, ownerId, cardId))) return null;
  let manifest = await db
    .prepare(
      `SELECT object_key, EXISTS (${sharedFanArt}) AS fan_art
       FROM art_manifest WHERE card_id = ?1 AND variant = ?2`,
    )
    .bind(cardId, variant)
    .first<{ object_key: string; fan_art: number }>();
  if (!manifest) {
    const cached = await cacheTcgdexArt(db, art, cardId, variant);
    if (cached) manifest = { object_key: cached, fan_art: 0 };
  }
  if (!manifest) return null;
  const rangeHeader = request.headers.get('range');
  if (!validRangeHeader(rangeHeader))
    return new Response(null, { status: 416, headers: { 'accept-ranges': 'bytes' } });
  const object = await art.get(manifest.object_key, { range: request.headers });
  if (!object || !('body' in object)) return null;
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  const revision = new URL(request.url).searchParams.get('v');
  const versioned =
    revision === manifest.object_key.slice(manifest.object_key.lastIndexOf('/') + 1);
  const revalidate = revision === 'current' || (manifest.fan_art && !versioned);
  headers.set(
    'cache-control',
    revalidate ? 'private, no-cache' : 'private, max-age=31536000, immutable',
  );
  headers.set('accept-ranges', 'bytes');
  const validators = request.headers.get('if-none-match')?.split(',') ?? [];
  const etagMatches = validators.some((value) => {
    const validator = value.trim().replace(/^W\//u, '');
    return validator === '*' || validator === object.httpEtag;
  });
  if (revalidate && !rangeHeader && etagMatches) {
    await object.body.cancel();
    return new Response(null, { status: 304, headers });
  }
  if (object.range) {
    const range = normalizedRange(object.range, object.size);
    headers.set(
      'content-range',
      `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
    );
    headers.set('content-length', String(range.length));
  } else {
    headers.set('content-length', String(object.size));
  }
  return new Response(object.body, { headers, status: object.range ? 206 : 200 });
}

async function fetchImageBytes(
  url: string,
  headers: Record<string, string>,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (!response.ok || declared > MAX_ART_BYTES) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength > 0 && bytes.byteLength <= MAX_ART_BYTES ? bytes : null;
}

async function storeCachedArt(
  db: D1Database,
  art: R2Bucket,
  cardId: string,
  variant: ArtVariant,
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  buildObjectKey: (cardId: string, variant: ArtVariant, checksum: string) => string,
): Promise<string> {
  const checksum = await sha256(bytes);
  const objectKey = buildObjectKey(cardId, variant, checksum);
  await art.put(objectKey, bytes, { httpMetadata: { contentType } });
  await db
    .prepare(
      `INSERT INTO art_manifest (card_id, variant, object_key, sha256, bytes, version, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)
       ON CONFLICT(card_id, variant) DO UPDATE SET
         object_key = excluded.object_key, sha256 = excluded.sha256, bytes = excluded.bytes,
         version = art_manifest.version + 1, updated_at = excluded.updated_at
       WHERE art_manifest.sha256 <> excluded.sha256`,
    )
    .bind(cardId, variant, objectKey, checksum, bytes.byteLength, nowSeconds())
    .run();
  return objectKey;
}

async function cacheTcgdexArt(
  db: D1Database,
  art: R2Bucket,
  cardId: string,
  variant: ArtVariant,
): Promise<string | null> {
  const source = await db
    .prepare(
      `SELECT source_id, language FROM card_sources
       WHERE card_id = ?1 AND provider = 'tcgdex' AND active = 1
       ORDER BY imported_at DESC LIMIT 1`,
    )
    .bind(cardId)
    .first<{ source_id: string; language: string }>();
  if (!source || !/^[a-z]{2}(?:-[a-z]{2})?$/u.test(source.language)) return null;
  try {
    const detail = await fetch(
      `https://api.tcgdex.net/v2/${encodeURIComponent(source.language)}/cards/${encodeURIComponent(source.source_id)}`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) },
    );
    if (!detail.ok) return null;
    const payload: unknown = await detail.json();
    const imageBase = tcgdexArtImageBase(payload, source.source_id, source.language);
    if (imageBase) {
      const bytes = await fetchImageBytes(`${imageBase}/${variant}.webp`, {
        accept: 'image/webp',
      });
      if (bytes && isWebp(bytes))
        return storeCachedArt(db, art, cardId, variant, bytes, 'image/webp', artObjectKey);
    }
    // TCGdex has no image of its own for this printing (a real gap, not just
    // a network failure) - fall back to the TCGplayer product image TCGdex's
    // own payload links the card to.
    const productId = tcgplayerProductId(payload);
    if (productId) {
      const bytes = await fetchImageBytes(
        `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_in_1000x1000.jpg`,
        { accept: 'image/jpeg' },
      );
      if (bytes && isJpeg(bytes))
        return storeCachedArt(db, art, cardId, variant, bytes, 'image/jpeg', tcgplayerArtObjectKey);
    }
    const officialUrl = officialPokemonArtUrl(payload, source.source_id, source.language);
    if (officialUrl) {
      const bytes = await fetchImageBytes(officialUrl, { accept: 'image/png' });
      if (bytes && isPng(bytes))
        return storeCachedArt(db, art, cardId, variant, bytes, 'image/png', officialArtObjectKey);
    }
    return null;
  } catch (error) {
    logWarn({
      evt: 'art.tcgdex_cache_failed',
      cardId,
      variant,
      err: describeError(error),
    });
    return null;
  }
}

export async function getTcgdexPreviewArtResponse(
  art: R2Bucket,
  imageBaseValue: string,
  variant: ArtVariant,
): Promise<Response | null> {
  let imageBase: URL;
  try {
    imageBase = new URL(imageBaseValue);
  } catch {
    return null;
  }
  if (
    imageBase.protocol !== 'https:' ||
    imageBase.hostname !== 'assets.tcgdex.net' ||
    imageBase.pathname.includes('/tcgp/') ||
    imageBase.search ||
    imageBase.hash
  )
    return null;
  const source = imageBase.href.replace(/\/+$/u, '');
  const identity = await sha256(new TextEncoder().encode(`${source}\u0000${variant}`));
  const objectKey = `previews/${identity}/${variant}.webp`;
  let object = await art.get(objectKey);
  if (!object || !('body' in object)) {
    try {
      const response = await fetch(`${source}/${variant}.webp`, {
        headers: { accept: 'image/webp', 'user-agent': 'pokedex-national-preview/1' },
        signal: AbortSignal.timeout(30_000),
      });
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (!response.ok || declared > MAX_ART_BYTES) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_ART_BYTES || !isWebp(bytes)) return null;
      await art.put(objectKey, bytes, { httpMetadata: { contentType: 'image/webp' } });
      object = await art.get(objectKey);
    } catch (error) {
      logWarn({ evt: 'art.tcgdex_preview_failed', variant, err: describeError(error) });
      return null;
    }
  }
  if (!object || !('body' in object)) return null;
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('content-length', String(object.size));
  headers.set('cache-control', 'private, max-age=31536000, immutable');
  return new Response(object.body, { headers });
}

export async function listArtManifest(
  db: D1Database,
  ownerId: string,
  cursor: string | null,
  limit: number,
): Promise<{
  entries: Array<{ cardId: string; variant: ArtVariant; sha256: string; bytes: number }>;
  cursor: string | null;
}> {
  const [cardId, variant] = cursor?.split('|', 2) ?? ['', ''];
  const result = await db
    .prepare(
      `SELECT manifest.card_id, manifest.variant, manifest.sha256, manifest.bytes
       FROM art_manifest manifest JOIN catalogue_cards card ON card.id = manifest.card_id
       WHERE (card.owner_id IS NULL OR card.owner_id = ?4)
         AND (manifest.card_id > ?1 OR (manifest.card_id = ?1 AND manifest.variant > ?2))
       ORDER BY manifest.card_id, manifest.variant LIMIT ?3`,
    )
    .bind(cardId, variant, limit + 1, ownerId)
    .all<{ card_id: string; variant: ArtVariant; sha256: string; bytes: number }>();
  const rows = result.results.slice(0, limit);
  return {
    entries: rows.map((row) => ({
      cardId: row.card_id,
      variant: row.variant,
      sha256: row.sha256,
      bytes: row.bytes,
    })),
    cursor:
      result.results.length > limit && rows.length > 0
        ? `${rows.at(-1)?.card_id ?? ''}|${rows.at(-1)?.variant ?? ''}`
        : null,
  };
}
