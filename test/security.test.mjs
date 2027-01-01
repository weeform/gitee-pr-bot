import assert from 'node:assert/strict';
import test from 'node:test';
import { GiteeClient } from '../lib/gitee.mjs';
import { ReviewError, runReview } from '../lib/review.mjs';

test('Gitee requests send the token in Authorization, not the URL', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url: new URL(url), options };
    return new Response('{"ok":true}', { status: 200 });
  };

  try {
    const client = new GiteeClient({ token: 'test-token' });
    await client.request('GET', '/user', { query: { scope: 'user' } });
    assert.equal(request.options.headers.Authorization, 'Bearer test-token');
    assert.equal(request.url.searchParams.has('access_token'), false);
    assert.equal(request.url.searchParams.get('scope'), 'user');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('review data sharing is opt-in and blocks before launching a process', () => {
  assert.throws(
    () => runReview({
      repo: 'owner/repository',
      pr: { number: 1 },
      files: [],
      truncated: false,
      config: { review: { allowExternalData: false } },
      exec: { claude: 'must-not-run' },
    }),
    error => error instanceof ReviewError && /allowExternalData/.test(error.message),
  );
});
