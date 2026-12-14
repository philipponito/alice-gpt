import assert from 'node:assert/strict';
import test from 'node:test';
import { redis } from '../lib/store.mjs';

test('invalid VPS configuration fails closed without sending commands to the previous store or disclosing credentials', async () => {
  const previous = process.env.ALICE_REDIS_VPS;
  const originalFetch = globalThis.fetch;
  let requests = 0;
  process.env.ALICE_REDIS_VPS = JSON.stringify({password:'PRIVATE_CONFIGURATION_DETAIL'});
  globalThis.fetch = async () => { requests++; throw new Error('unexpected_fallback'); };
  try {
    await assert.rejects(redis([['SET','alice:test','value']],200), error => error.message === 'storage_unavailable');
    assert.equal(requests,0);
  } finally {
    globalThis.fetch = originalFetch;
    if(previous === undefined) delete process.env.ALICE_REDIS_VPS;
    else process.env.ALICE_REDIS_VPS = previous;
  }
});
