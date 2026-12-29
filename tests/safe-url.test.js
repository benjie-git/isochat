'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {
  isPrivateIPv4,
  isPrivateIPv6,
  isPrivateAddress,
  assertSafeUrl,
  readResponseText,
  parseRetryAfterMs,
} = require('../lib/safe-url');

test('isPrivateIPv4 and isPrivateIPv6 classify private, loopback, metadata, and public IPs', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
    assert.equal(isPrivateIPv4(ip), true, ip);
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
    assert.equal(isPrivateIPv4(ip), false, ip);
    assert.equal(isPrivateAddress(ip), false, ip);
  }

  for (const ip of ['::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '2001:db8::1', 'ff02::1']) {
    assert.equal(isPrivateIPv6(ip), true, ip);
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateIPv6('2606:2800:220:1:248:1893:25c8:1946'), false);
  assert.equal(isPrivateAddress('not-an-ip'), true);
});

test('assertSafeUrl rejects non-http, credentials, localhost, internal, and private IPs', async () => {
  await assert.rejects(() => assertSafeUrl('file:///etc/passwd'), /http:\/\/ and https:\/\//i);
  await assert.rejects(() => assertSafeUrl('https://user:pass@example.com/'), /credentials/i);
  await assert.rejects(() => assertSafeUrl('http://localhost:8080/'), /Local and private/i);
  await assert.rejects(() => assertSafeUrl('http://metadata.google.internal/'), /Local and private/i);
  await assert.rejects(() => assertSafeUrl('http://169.254.169.254/latest/meta-data/'), /Local and private/i);
  await assert.rejects(() => assertSafeUrl('http://[::1]/'), /Local and private/i);

  const ok = await assertSafeUrl('https://93.184.216.34/page');
  assert.equal(ok.hostname, '93.184.216.34');
});

test('readResponseText enforces maxBytes and reports truncation', async () => {
  const chunks = [Buffer.from('hello '), Buffer.from('world!')];
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const res = { body: stream };
  const result = await readResponseText(res, 8);
  assert.equal(result.text, 'hello wo');
  assert.equal(result.truncated, true);
});

test('readResponseText decompresses gzip responses and caps decoded bytes', async () => {
  const compressed = zlib.gzipSync(Buffer.from('hello gzip world'));
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(compressed));
      controller.close();
    },
  });
  const res = { headers: new Headers({ 'content-encoding': 'gzip' }), body: stream };
  const result = await readResponseText(res, 6);
  assert.equal(result.text, 'hello ');
  assert.equal(result.truncated, true);
});

test('parseRetryAfterMs parses seconds and rejects missing values', () => {
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('not-a-date'), null);
});
