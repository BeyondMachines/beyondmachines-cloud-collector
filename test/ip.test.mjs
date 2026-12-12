import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isIPv4, isPublicIPv4 } from '../common/ip.mjs';

test('isIPv4 accepts dotted quads only', () => {
  assert.equal(isIPv4('3.120.40.20'), true);
  assert.equal(isIPv4('255.255.255.255'), true);
  for (const bad of ['3.120.40', '3.120.40.256', '03.1.1.1', '::1', '2001:db8::1', 'a.b.c.d', '', null, 1234]) {
    assert.equal(isIPv4(bad), false, String(bad));
  }
});

test('isPublicIPv4 drops private and reserved ranges', () => {
  for (const ip of ['3.120.40.20', '34.89.10.1', '8.8.8.8', '100.63.255.255', '172.15.0.1', '172.32.0.1', '100.128.0.1']) {
    assert.equal(isPublicIPv4(ip), true, ip);
  }
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '192.0.2.5', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '198.18.0.1', '192.88.99.1', '192.0.0.8']) {
    assert.equal(isPublicIPv4(ip), false, ip);
  }
});
