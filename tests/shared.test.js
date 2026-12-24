'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_API_BASE,
  FALLBACK_MODELS,
  parseLocalPort,
  normalizeLocalPort,
  localApiBase,
  normalizeApiBase,
} = require('../lib/shared');

test('parseLocalPort and normalizeLocalPort validate port ranges', () => {
  assert.equal(parseLocalPort(''), null);
  assert.equal(parseLocalPort('   '), null);
  assert.equal(parseLocalPort('11434'), 11434);
  assert.equal(parseLocalPort('1'), 1);
  assert.equal(parseLocalPort('65535'), 65535);

  assert.throws(() => parseLocalPort('0'), /between 1 and 65535/i);
  assert.throws(() => parseLocalPort('65536'), /between 1 and 65535/i);
  assert.throws(() => parseLocalPort('abc'), /whole number/i);
  assert.throws(() => parseLocalPort('-5'), /whole number/i);

  assert.equal(normalizeLocalPort(''), '');
  assert.equal(normalizeLocalPort(' 8080 '), '8080');
  assert.equal(normalizeLocalPort('0'), '');
  assert.equal(normalizeLocalPort('99999'), '');
  assert.equal(normalizeLocalPort('nope'), '');

  assert.equal(localApiBase(11434), 'http://127.0.0.1:11434/v1');
});

test('normalizeApiBase enforces https for remote hosts and allows http for localhost', () => {
  assert.equal(normalizeApiBase(''), DEFAULT_API_BASE);
  assert.equal(normalizeApiBase('api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(normalizeApiBase('https://api.example.com/v1/?a=1#frag'), 'https://api.example.com/v1');
  assert.equal(normalizeApiBase('http://localhost:8080/v1/'), 'http://localhost:8080/v1');
  assert.equal(normalizeApiBase('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');

  assert.throws(() => normalizeApiBase('http://api.example.com/v1'), /Use https/i);
  assert.throws(() => normalizeApiBase('http://[invalid'), /not valid/i);
});

test('FALLBACK_MODELS has well-formed entries', () => {
  assert.ok(Array.isArray(FALLBACK_MODELS) && FALLBACK_MODELS.length >= 1);
  for (const model of FALLBACK_MODELS) {
    assert.equal(typeof model.id, 'string');
    assert.ok(model.id.length > 0);
    assert.ok(Array.isArray(model.efforts) && model.efforts.length > 0);
    assert.ok(model.context > 0);
    assert.ok(model.maxOutput > 0);
  }
});
