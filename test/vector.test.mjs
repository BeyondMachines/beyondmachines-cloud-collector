import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { test } from 'node:test';
import { makeVector } from './vectors/make-vector.mjs';
import { decryptJwe } from './helpers.mjs';

test('make-vector output decrypts with its own private key', () => {
  const v = makeVector();
  const { header, payload } = decryptJwe(v.jwe, createPrivateKey(v.private_key_pem));
  assert.deepEqual(header, v.protected_header);
  assert.deepEqual(payload, v.payload);
});
