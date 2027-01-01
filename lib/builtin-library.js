/*
 * Pure UMD helpers for syncing built-in catalog entries (skills and personas)
 * into a user's local library on every launch.
 *
 * - Unedited built-ins update in place when the app's catalog changes.
 * - Edited built-ins are never overwritten; when the catalog changes, a fresh
 *   copy of the updated built-in is added alongside the user's edited copy.
 * - Deleted built-ins are tombstoned by content hash so an unchanged version
 *   is not revived, while a newer catalog version is added back in.
 */
(function (root) {
  'use strict';

  function normalizeField(value) {
    return String(value || '').replace(/\r\n?/g, '\n').trim();
  }

  // Deterministic dual 32-bit FNV-1a hash (16 hex chars) over the built-in's
  // content fields. Pure JS so it works synchronously in both renderer and Node.
  function hashEntryFields(entry) {
    const payload = [
      normalizeField(entry && entry.name),
      normalizeField(entry && entry.description),
      normalizeField(entry && entry.instructions),
    ].join('\u0000');
    let h1 = 0x811c9dc5;
    let h2 = 0x050c5d1f;
    for (let i = 0; i < payload.length; i += 1) {
      const code = payload.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code;
      h2 = Math.imul(h2, 0x01000193);
      h2 ^= h2 >>> 13;
    }
    return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }

  function sanitizeTombstones(raw) {
    const deleted = {};
    const source = raw && typeof raw === 'object' && raw.deleted && typeof raw.deleted === 'object'
      ? raw.deleted
      : null;
    if (source) {
      for (const [key, value] of Object.entries(source)) {
        if (typeof key !== 'string' || !key.trim()) continue;
        if (typeof value !== 'string' || !value.trim()) continue;
        deleted[key.trim().slice(0, 160)] = value.trim().slice(0, 64);
      }
    }
    return { deleted };
  }

  function isUneditedBuiltin(entry) {
    if (!entry || typeof entry.builtinId !== 'string' || !entry.builtinId) return false;
    if (typeof entry.builtinHash !== 'string' || !entry.builtinHash) return false;
    return hashEntryFields(entry) === entry.builtinHash;
  }

  function syncBuiltinLibrary({ entries, catalog, tombstones, createId, now = Date.now() }) {
    const list = Array.isArray(entries) ? entries.map((item) => ({ ...item })) : [];
    const seeds = Array.isArray(catalog) ? catalog : [];
    const state = sanitizeTombstones(tombstones);
    const deleted = state.deleted;
    let changed = false;
    let tombstonesChanged = false;

    const catalogById = new Map();
    const catalogHashes = new Map();
    for (const seed of seeds) {
      if (!seed || typeof seed.id !== 'string' || !seed.id.trim()) continue;
      catalogById.set(seed.id, seed);
      catalogHashes.set(seed.id, hashEntryFields(seed));
    }

    // Legacy migration: adopt pre-existing entries whose id matches a catalog
    // id but that predate builtinId/builtinHash tracking.
    for (const entry of list) {
      if (entry.builtinId) continue;
      const seed = catalogById.get(entry.id);
      if (!seed) continue;
      entry.builtinId = seed.id;
      if (entry.createdAt === entry.updatedAt) {
        entry.builtinHash = hashEntryFields(entry);
      } else {
        // User edited this entry before built-in tracking existed. Anchor its
        // baseline to the current catalog hash so we don't emit a surprise
        // duplicate on the upgrade launch, while future catalog updates will
        // add a fresh copy alongside the edited entry.
        entry.builtinHash = catalogHashes.get(seed.id);
      }
      changed = true;
    }

    const usedIds = new Set(list.map((entry) => entry.id));
    const allocateId = (preferredId) => {
      if (preferredId && !usedIds.has(preferredId)) {
        usedIds.add(preferredId);
        return preferredId;
      }
      let next = typeof createId === 'function' ? createId() : `builtin-${Math.random().toString(36).slice(2, 10)}`;
      while (usedIds.has(next)) {
        next = typeof createId === 'function' ? createId() : `builtin-${Math.random().toString(36).slice(2, 10)}`;
      }
      usedIds.add(next);
      return next;
    };

    for (const seed of seeds) {
      if (!seed || typeof seed.id !== 'string' || !seed.id.trim()) continue;
      const catalogHash = catalogHashes.get(seed.id);
      const matching = list.filter((entry) => entry.builtinId === seed.id);
      const unedited = matching.find((entry) => isUneditedBuiltin(entry));

      if (unedited) {
        if (unedited.builtinHash !== catalogHash) {
          unedited.name = seed.name;
          unedited.description = seed.description || '';
          unedited.instructions = seed.instructions;
          unedited.builtinHash = catalogHash;
          unedited.updatedAt = now;
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(deleted, seed.id)) {
          delete deleted[seed.id];
          tombstonesChanged = true;
        }
        continue;
      }

      if (matching.length > 0) {
        // All matching entries have been edited by the user.
        if (matching.some((entry) => entry.builtinHash === catalogHash)) {
          continue;
        }
        if (deleted[seed.id] === catalogHash) {
          continue;
        }
        list.push({
          id: allocateId(''),
          name: seed.name,
          description: seed.description || '',
          instructions: seed.instructions,
          builtinId: seed.id,
          builtinHash: catalogHash,
          createdAt: now,
          updatedAt: now,
        });
        changed = true;
        if (Object.prototype.hasOwnProperty.call(deleted, seed.id)) {
          delete deleted[seed.id];
          tombstonesChanged = true;
        }
        continue;
      }

      // No local entries for this built-in.
      if (deleted[seed.id] === catalogHash) {
        continue;
      }
      list.push({
        id: allocateId(seed.id),
        name: seed.name,
        description: seed.description || '',
        instructions: seed.instructions,
        builtinId: seed.id,
        builtinHash: catalogHash,
        createdAt: now,
        updatedAt: now,
      });
      changed = true;
      if (Object.prototype.hasOwnProperty.call(deleted, seed.id)) {
        delete deleted[seed.id];
        tombstonesChanged = true;
      }
    }

    return {
      entries: list,
      tombstones: { deleted },
      changed,
      tombstonesChanged,
    };
  }

  function recordBuiltinDeletion({ entry, catalog, tombstones }) {
    const state = sanitizeTombstones(tombstones);
    if (!entry || typeof entry.builtinId !== 'string' || !entry.builtinId) {
      return state;
    }
    const seeds = Array.isArray(catalog) ? catalog : [];
    const seed = seeds.find((item) => item && item.id === entry.builtinId);
    const hash = seed ? hashEntryFields(seed) : (typeof entry.builtinHash === 'string' ? entry.builtinHash : '');
    if (hash) {
      state.deleted[entry.builtinId] = hash;
    }
    return state;
  }

  const api = {
    hashEntryFields,
    sanitizeTombstones,
    isUneditedBuiltin,
    syncBuiltinLibrary,
    recordBuiltinDeletion,
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ISOCHAT_BUILTIN_LIBRARY = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
