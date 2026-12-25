import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupArtOrphans } from '../../lib/art';
import { createSession, SESSION_COOKIE } from '../../lib/auth';
import { applyAllMigrations, sqliteD1 } from '../../lib/d1-test-helper';
import { apiRoutes } from './index';

// A one-pixel JPEG. The browser resizes the actual artwork before submitting it.
const jpeg =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z';

let database: DatabaseSync;
let db: D1Database;
let env: CloudflareEnv;
const put = vi.fn(() => Promise.resolve({}));
const head = vi.fn((): Promise<object | null> => Promise.resolve({}));
const remove = vi.fn(() => Promise.resolve());

beforeEach(() => {
  put.mockReset();
  put.mockResolvedValue({});
  head.mockReset();
  head.mockResolvedValue({});
  remove.mockClear();
  database = new DatabaseSync(':memory:');
  applyAllMigrations(database);
  database.exec(`
    INSERT INTO users (id, label, role, created_at) VALUES
      ('admin', 'Admin', 'admin', 1), ('member', 'Member', 'member', 1);
    INSERT INTO catalogue_cards
      (id, name, language, category, set_id, set_name, number, is_custom, owner_id, created_at, updated_at)
    VALUES
      ('fan', 'Fan art', 'en', 'pokemon', 'fan', 'Fan art', '1', 1, NULL, 1, 1),
      ('private', 'Private', 'en', 'pokemon', 'fan', 'Fan art', '2', 1, 'member', 1, 1),
      ('official', 'Official', 'en', 'pokemon', 'official', 'Official', '1', 0, NULL, 1, 1);
    INSERT INTO card_sources (provider, source_id, card_id, language, source_updated_at, checksum, active, imported_at)
    VALUES ('fan-art', 'fan', 'fan', 'en', 1, 'old', 1, 1);
    INSERT INTO art_manifest (card_id, variant, object_key, sha256, bytes, version, updated_at)
    VALUES ('fan', 'high', 'old-high.webp', 'old', 5, 1, 1),
      ('fan', 'low', 'old-low.webp', 'old', 5, 1, 1);
  `);
  db = sqliteD1(database);
  env = {
    DB: db,
    ART: { put, head, delete: remove },
    SESSION_SECRET: 'fan-art-test-session-secret-thirty-two-bytes',
    SESSION_SECRET_PREV: '',
  } as unknown as CloudflareEnv;
});

afterEach(() => database.close());

async function replace(cardId: string, userId: string, low = jpeg): Promise<Response> {
  const token = await createSession(db, { sub: userId, label: userId }, env);
  return apiRoutes.request(
    `/catalogue/${cardId}/fan-art`,
    {
      method: 'PUT',
      headers: { cookie: `${SESSION_COOKIE}=${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ high: jpeg, low }),
    },
    env,
  );
}

function manifests() {
  return database.prepare('SELECT object_key, version FROM art_manifest ORDER BY variant').all();
}

describe('shared fan-art replacement', () => {
  it('swaps both images, updates provenance, and treats an identical retry as a no-op', async () => {
    const original = manifests();
    const response = await replace('fan', 'admin');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, changed: true });
    const updated = manifests();
    expect(updated).not.toEqual(original);
    expect(updated).toMatchObject([{ version: 2 }, { version: 2 }]);
    expect(database.prepare('SELECT checksum FROM card_sources').get()).toEqual(
      database.prepare("SELECT sha256 AS checksum FROM art_manifest WHERE variant = 'high'").get(),
    );
    expect(await (await replace('fan', 'admin')).json()).toMatchObject({ changed: false });
    expect(manifests()).toEqual(updated);
    expect(put).toHaveBeenCalledTimes(2);
    expect(
      database
        .prepare("SELECT actor, target FROM audit WHERE action = 'catalogue.fan_art.replace'")
        .all(),
    ).toEqual([{ actor: 'admin', target: 'fan' }]);
  });

  it('protects staged replacement objects during an immediate orphan sweep', async () => {
    put.mockImplementationOnce(async () => {
      await cleanupArtOrphans(db, env.ART, Math.floor(Date.now() / 1000));
      return {};
    });
    const response = await replace('fan', 'admin');
    expect(response.status).toBe(200);
    expect(remove).not.toHaveBeenCalled();
    expect(manifests()).toMatchObject([{ version: 2 }, { version: 2 }]);
  });

  it('repairs a missing artwork object even when the uploaded checksums match', async () => {
    expect((await replace('fan', 'admin')).status).toBe(200);
    head.mockResolvedValueOnce(null);
    const response = await replace('fan', 'admin');
    expect(await response.json()).toMatchObject({ ok: true, changed: true });
    expect(manifests()).toMatchObject([{ version: 3 }, { version: 3 }]);
  });

  it.each([
    ['fan', 'member', jpeg, 403],
    ['private', 'admin', jpeg, 404],
    ['official', 'admin', jpeg, 404],
    ['fan', 'admin', 'AAAA', 400],
  ])('rejects an invalid or unauthorised change for %s as %s', async (card, user, low, status) => {
    const original = manifests();
    expect((await replace(card, user, low)).status).toBe(status);
    expect(manifests()).toEqual(original);
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves both manifests when storage fails after one image was written', async () => {
    const original = manifests();
    put.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Storage unavailable'));
    expect((await replace('fan', 'admin')).status).toBe(500);
    expect(manifests()).toEqual(original);
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM art_orphans WHERE reason = 'fan_art_staged'")
        .get(),
    ).toEqual({ count: 2 });
  });
});
