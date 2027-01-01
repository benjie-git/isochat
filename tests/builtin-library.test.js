'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const LIB = require('../lib/builtin-library');

let idSeq = 0;
function nextId() {
  idSeq += 1;
  return `local-${idSeq}`;
}

const V1_CATALOG = [
  { id: 'builtin-a', name: 'Alpha', description: 'First', instructions: 'Do A v1.' },
  { id: 'builtin-b', name: 'Beta', description: 'Second', instructions: 'Do B v1.' },
];

const V2_CATALOG = [
  { id: 'builtin-a', name: 'Alpha', description: 'First', instructions: 'Do A v2.' },
  { id: 'builtin-b', name: 'Beta', description: 'Second', instructions: 'Do B v1.' },
  { id: 'builtin-c', name: 'Gamma', description: 'Third', instructions: 'Do C v1.' },
];

test('fresh install seeds the full catalog and idempotently skips on relaunch', () => {
  const first = LIB.syncBuiltinLibrary({
    entries: [],
    catalog: V1_CATALOG,
    tombstones: { deleted: {} },
    createId: nextId,
    now: 1000,
  });
  assert.equal(first.changed, true);
  assert.equal(first.entries.length, 2);
  assert.equal(first.entries[0].id, 'builtin-a');
  assert.equal(first.entries[0].builtinId, 'builtin-a');
  assert.equal(first.entries[0].builtinHash, LIB.hashEntryFields(V1_CATALOG[0]));

  const second = LIB.syncBuiltinLibrary({
    entries: first.entries,
    catalog: V1_CATALOG,
    tombstones: first.tombstones,
    createId: nextId,
    now: 2000,
  });
  assert.equal(second.changed, false);
  assert.equal(second.entries.length, 2);
});

test('unedited built-in updates in place when catalog changes, and new built-ins are added', () => {
  const initial = LIB.syncBuiltinLibrary({
    entries: [],
    catalog: V1_CATALOG,
    tombstones: { deleted: {} },
    createId: nextId,
    now: 1000,
  });

  const updated = LIB.syncBuiltinLibrary({
    entries: initial.entries,
    catalog: V2_CATALOG,
    tombstones: initial.tombstones,
    createId: nextId,
    now: 2000,
  });
  assert.equal(updated.changed, true);
  assert.equal(updated.entries.length, 3);
  const alpha = updated.entries.find((e) => e.builtinId === 'builtin-a');
  assert.equal(alpha.id, 'builtin-a');
  assert.equal(alpha.instructions, 'Do A v2.');
  assert.equal(alpha.builtinHash, LIB.hashEntryFields(V2_CATALOG[0]));
  assert.ok(updated.entries.some((e) => e.builtinId === 'builtin-c'));
});

test('edited built-in is preserved and updated catalog version is added as a separate copy once', () => {
  const initial = LIB.syncBuiltinLibrary({
    entries: [],
    catalog: V1_CATALOG,
    tombstones: { deleted: {} },
    createId: nextId,
    now: 1000,
  });

  // User edits Alpha.
  const entries = initial.entries.map((e) => (
    e.id === 'builtin-a' ? { ...e, instructions: 'My custom A.' } : e
  ));

  // Relaunch on v1: no duplicate added.
  const sameVersion = LIB.syncBuiltinLibrary({
    entries,
    catalog: V1_CATALOG,
    tombstones: initial.tombstones,
    createId: nextId,
    now: 1500,
  });
  assert.equal(sameVersion.changed, false);
  assert.equal(sameVersion.entries.length, 2);

  // Upgrade to v2: edited v1 stays intact, fresh v2 copy is added separately.
  const upgraded = LIB.syncBuiltinLibrary({
    entries: sameVersion.entries,
    catalog: V2_CATALOG,
    tombstones: sameVersion.tombstones,
    createId: nextId,
    now: 2000,
  });
  assert.equal(upgraded.changed, true);
  const alphas = upgraded.entries.filter((e) => e.builtinId === 'builtin-a');
  assert.equal(alphas.length, 2);
  assert.equal(alphas[0].instructions, 'My custom A.');
  assert.equal(alphas[1].instructions, 'Do A v2.');
  assert.notEqual(alphas[0].id, alphas[1].id);

  // Relaunch on v2: no additional duplicate.
  const relaunch = LIB.syncBuiltinLibrary({
    entries: upgraded.entries,
    catalog: V2_CATALOG,
    tombstones: upgraded.tombstones,
    createId: nextId,
    now: 2500,
  });
  assert.equal(relaunch.changed, false);
  assert.equal(relaunch.entries.filter((e) => e.builtinId === 'builtin-a').length, 2);
});

test('versioned tombstone prevents reviving unchanged deleted item, but revives when catalog updates', () => {
  const initial = LIB.syncBuiltinLibrary({
    entries: [],
    catalog: V1_CATALOG,
    tombstones: { deleted: {} },
    createId: nextId,
    now: 1000,
  });

  // User deletes Alpha (v1).
  const alpha = initial.entries.find((e) => e.builtinId === 'builtin-a');
  const remaining = initial.entries.filter((e) => e.id !== alpha.id);
  const tombstones = LIB.recordBuiltinDeletion({
    entry: alpha,
    catalog: V1_CATALOG,
    tombstones: initial.tombstones,
  });

  // Relaunch on v1: Alpha stays deleted.
  const stillV1 = LIB.syncBuiltinLibrary({
    entries: remaining,
    catalog: V1_CATALOG,
    tombstones,
    createId: nextId,
    now: 1500,
  });
  assert.equal(stillV1.changed, false);
  assert.equal(stillV1.entries.some((e) => e.builtinId === 'builtin-a'), false);

  // App updates Alpha to v2: new v2 Alpha is added back and tombstone is cleared.
  const upgraded = LIB.syncBuiltinLibrary({
    entries: stillV1.entries,
    catalog: V2_CATALOG,
    tombstones: stillV1.tombstones,
    createId: nextId,
    now: 2000,
  });
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.tombstonesChanged, true);
  const revived = upgraded.entries.find((e) => e.builtinId === 'builtin-a');
  assert.ok(revived);
  assert.equal(revived.instructions, 'Do A v2.');
  assert.equal(upgraded.tombstones.deleted['builtin-a'], undefined);
});

test('legacy migration adopts unedited entries for in-place update and preserves edited entries without immediate duplicate', () => {
  const legacyEntries = [
    { id: 'builtin-a', name: 'Alpha', description: 'First', instructions: 'Do A v1.', createdAt: 100, updatedAt: 100 },
    { id: 'builtin-b', name: 'Beta', description: 'Second', instructions: 'User edited B.', createdAt: 100, updatedAt: 500 },
  ];

  const migrated = LIB.syncBuiltinLibrary({
    entries: legacyEntries,
    catalog: V2_CATALOG,
    tombstones: { deleted: {} },
    createId: nextId,
    now: 2000,
  });
  assert.equal(migrated.changed, true);
  const alpha = migrated.entries.find((e) => e.builtinId === 'builtin-a');
  assert.equal(alpha.instructions, 'Do A v2.');
  const betas = migrated.entries.filter((e) => e.builtinId === 'builtin-b');
  assert.equal(betas.length, 1);
  assert.equal(betas[0].instructions, 'User edited B.');
});
