import assert from 'assert';
import { enforceResultSizeLimit, MAX_RESULT_BYTES } from '../lib/output-limits.js';

const sizeOf = (r) => Buffer.byteLength(JSON.stringify(r), 'utf8');

describe('enforceResultSizeLimit', function () {
  it('keeps every source represented when a citation-details payload is too large', function () {
    const post = (i) => ({ url: `https://example.com/${i}`, summary: 'x'.repeat(400), author: { name: `author-${i}` } });
    const result = {
      content: [{ type: 'text', text: 'summary' }],
      structuredContent: {
        counts: {
          news: { posts_count: 300, unique_users_count: 300, unique_users: Array.from({ length: 300 }, (_, i) => `u${i}`) },
          bluesky: { posts_count: 900, unique_users_count: 900, unique_users: Array.from({ length: 900 }, (_, i) => `b${i}`) },
        },
        posts: {
          news: Array.from({ length: 300 }, (_, i) => post(i)),
          bluesky: Array.from({ length: 900 }, (_, i) => post(i)),
        },
      },
    };

    const out = enforceResultSizeLimit(result);
    const sc = out.structuredContent;

    assert.strictEqual(sc.error, undefined, 'a trimmable payload should not fall through to the error');
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES);
    assert.strictEqual(sc.counts.news.unique_users, undefined, 'unique_users lists should be shed');
    assert.strictEqual(sc.counts.bluesky.unique_users_count, 900, 'the count beside them should survive');
    assert.ok(sc.posts.news.length > 0 && sc.posts.bluesky.length > 0, 'both sources should still be represented');
    assert.strictEqual(sc.truncated.posts.bluesky.available, 900);
    assert.match(out.content[0].text, /bluesky \(\d+ of 900\)/);

    // The digest the search measured is the digest being returned, so the
    // reported per-source counts match the posts actually present.
    const [, reported] = out.content[0].text.match(/bluesky \((\d+) of 900\)/);
    assert.strictEqual(Number(reported), sc.posts.bluesky.length);
  });

  it('keeps the digest in step with the data it trimmed', function () {
    const data = Array.from({ length: 400 }, (_, i) => ({
      attributes: { name: `source-${i}`, url: `https://example.com/${'x'.repeat(200)}/${i}` },
    }));
    const result = { content: [{ type: 'text', text: 'summary' }], structuredContent: { data } };

    const out = enforceResultSizeLimit(result);
    const kept = out.structuredContent.data.length;

    assert.ok(kept < 400, 'expected the data array to be trimmed');
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES, 'trimmed result should fit the budget');
    assert.ok(out.content[0].text.includes(`source-${kept - 1}`), 'digest should cover the last kept item');
    assert.ok(!out.content[0].text.includes(`source-${kept}`), 'digest should not name a dropped item');
  });

  it('returns a small result unchanged, with no truncation note', function () {
    const result = { content: [{ type: 'text', text: 'ok' }], structuredContent: { data: [1, 2, 3] } };
    const out = enforceResultSizeLimit(result);
    assert.deepStrictEqual(out.structuredContent.data, [1, 2, 3]);
    assert.ok(!out.content[0].text.includes('[truncated]'));
  });

  it('drops the included block first when over budget (cheapest to recover)', function () {
    const blob = 'x'.repeat(2000);
    const included = Array.from({ length: 500 }, (_, i) => ({ id: i, blob }));
    const result = { content: [{ type: 'text', text: 'summary' }], structuredContent: { data: [{ id: 1 }], included } };

    const out = enforceResultSizeLimit(result);

    assert.strictEqual(out.structuredContent.included, undefined, 'included should be dropped');
    assert.deepStrictEqual(out.structuredContent.data, [{ id: 1 }], 'data is untouched once included alone gets it under budget');
    assert.ok(out.content[0].text.includes('[truncated]'));
    assert.ok(out.content[0].text.includes('included'));
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES);
  });

  it('trims the data array from the end when dropping included is not enough', function () {
    const blob = 'y'.repeat(5000);
    const data = Array.from({ length: 400 }, (_, i) => ({ id: i, blob }));
    const result = { content: [{ type: 'text', text: 'summary' }], structuredContent: { data } };

    const out = enforceResultSizeLimit(result);

    assert.ok(out.structuredContent.data.length < 400 && out.structuredContent.data.length >= 1);
    assert.strictEqual(out.structuredContent.data[0].id, 0, 'keeps the earliest items, trims from the end');
    assert.strictEqual(out.structuredContent.meta.truncated, true);
    assert.strictEqual(out.structuredContent.meta.available, 400);
    assert.strictEqual(out.structuredContent.meta.returned, out.structuredContent.data.length);
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES);
  });

  it('trims a Details results list rather than discarding it', function () {
    const results = Array.from({ length: 90 }, (_, i) => ({ rank: i + 1, title: `Paper ${i}`, abstract: 'x'.repeat(600), cited_by_msm_count: 3 }));
    const result = { content: [{ type: 'text', text: 'summary' }], structuredContent: { found: 90, results } };

    const out = enforceResultSizeLimit(result);

    assert.ok(out.structuredContent.results.length < 90 && out.structuredContent.results.length >= 1);
    assert.strictEqual(out.structuredContent.meta.available, 90);
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES);
  });

  it('does not discard a successful trim when the appended note/meta lands at the boundary', function () {
    // Fine-grained items so the largest fitting prefix lands within a few bytes
    // of the cap. The meta/note appended after trimming must not flip a good
    // trimmed result into result_too_large (regression: it was being nuked).
    const maxBytes = 8 * 1024;
    const data = Array.from({ length: 1000 }, (_, i) => ({ i, v: 'aaaa' }));
    const result = { content: [{ type: 'text', text: 's' }], structuredContent: { data } };

    const out = enforceResultSizeLimit(result, maxBytes);

    assert.notStrictEqual(out.structuredContent.error, 'result_too_large', 'must keep the trim, not nuke it');
    assert.strictEqual(out.structuredContent.meta.truncated, true);
    assert.ok(out.structuredContent.data.length >= 1);
    assert.ok(sizeOf(out) <= maxBytes);
  });

  it('replaces the payload with an error when a single item still exceeds budget', function () {
    const huge = 'z'.repeat(MAX_RESULT_BYTES + 1000);
    const result = { content: [{ type: 'text', text: 'summary' }], structuredContent: { data: [{ id: 1, blob: huge }] } };

    const out = enforceResultSizeLimit(result);

    assert.strictEqual(out.structuredContent.error, 'result_too_large');
    assert.ok(out.content[0].text.includes('[truncated]'));
    assert.ok(sizeOf(out) <= MAX_RESULT_BYTES);
  });
});
