/**
 * @file        packages/agent/test/follow.test.js
 * @description Tests: a waiting Agent keeps telling the Coordinator it is there
 *
 * @author      Andrian Yablonskyy
 * @copyright   Copyright (c) 2026 Andrian Yablonskyy. All rights reserved.
 *
 * This file is part of TestHub and is proprietary and confidential.
 * Unauthorized copying, modification, distribution, or use of this file,
 * via any medium, is strictly prohibited without prior written permission
 * from AdSystem.PRO.
 */

'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  { followJob, keepFollowing } = require('../src/streaming');

const until = async (cond) => {
    for (let i = 0; i < 400 && !cond(); i++){
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(cond(), 'timed out');
  },
  failure = (status) => Object.assign(new Error('no'), { status });

test('it repeats, tries again soon after a failure, and stops with the job', async () => {
  const posts = [],
    stop = new AbortController(),
    done = keepFollowing({
      post: async (path) => {
        if (posts.push(path) === 2){
          throw failure(502);
        }
      }
    }, 'A-1', stop.signal, { everyMs: 10, retryMs: 1 });
  await until(() => posts.length >= 4);
  stop.abort();
  await done;
  const n = posts.length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(posts.length, n);
  assert.equal(posts[0], '/jobs/A-1/follow');
});

test('a Coordinator that doesn\'t know it is asked once', async () => {
  let n = 0;
  await keepFollowing({ post: async () => {
    n++;
    throw failure(404);
  } }, 'A-1', new AbortController().signal, { everyMs: 1, retryMs: 1 });
  assert.equal(n, 1);
});

test('only --wait follows this way: without it the job outlives the Agent', async () => {
  for (const waitMode of [true, false]){
    const posts = [],
      code = await followJob({
        post: async (path) => posts.push(path),
        streamEvents: async (path, { onEvent }) => {
          await new Promise((r) => setTimeout(r, 20));
          onEvent({ event: 'end', data: { state: 'PASSED' } });
        }
      }, 'A-1', { waitMode, print: () => {} });
    assert.equal(code, 0);
    assert.deepEqual(posts, waitMode ? ['/jobs/A-1/follow'] : []);
  }
});
