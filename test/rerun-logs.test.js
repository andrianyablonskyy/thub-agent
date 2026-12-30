/**
 * @file        packages/agent/test/rerun-logs.test.js
 * @description Tests: thub rerun (options -> changes, --edits-env) and thub logs (paging, --follow, NDJSON), against a fake Coordinator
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
  http = require('node:http'),
  path = require('node:path'),
  { spawn } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'src', 'cli.js'),
  LINES = Array.from({ length: 2500 }, (_, i) => ({ seq: i + 1, ts: '2026-12-30T12:00:00Z', stream: 'runner', line: `line ${i + 1}` }));

async function coordinator(t, { rerun = () => [201, { jobId: 'M-00002', state: 'QUEUED', rerunOf: 'A-00001' }] } = {}){
  const posts = [],
    server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req){
        body += chunk;
      }
      const url = new URL(req.url, 'http://x'),
        json = (code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      switch (url.pathname){
        case '/api/v1/agents/me/update': return json(200, {});
        case '/api/v1/jobs/A-00001': return json(200, { id: 'A-00001', state: 'FAILED' });
        case '/api/v1/jobs/A-00001/logs': {
          const after = Number(url.searchParams.get('after')),
            limit = Number(url.searchParams.get('limit'));
          return json(200, { lines: LINES.slice(after, after + limit) });
        }
        case '/api/v1/jobs/A-00001/logs/stream':
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const { seq, ...data }of LINES){
            res.write(`id: ${seq}\nevent: log\ndata: ${JSON.stringify(data)}\n\n`);
          }
          return res.end(`event: end\ndata: ${JSON.stringify({ state: 'FAILED' })}\n\n`);
        case '/api/v1/jobs/A-00001/rerun': {
          posts.push(JSON.parse(body));
          return json(...rerun());
        }
        default: return json(404, { error: 'Unknown job' });
      }
    });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`,
    thub = (args, env = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, THUB_URL: url, THUB_KEY: 'thk_x', THUB_NO_SELF_UPDATE: '1', ...env } });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  return { thub, posts };
}

test('thub rerun sends only the changes asked for', async (t) => {
  const { thub, posts } = await coordinator(t),
    r = await thub(['rerun', 'A-00001', '--detach', '--env', 'TOKEN', '--env', 'A=1,B=2', '--unset-env', 'OLD', '--any-client', '--label', 'fast',
      '--command', 'make test', '--timeout', '1h', '--no-dry-run', '--meta', 'why=flaky'], { TOKEN: 's3cret' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'Job M-00002 queued (rerun of A-00001)\n');
  assert.deepEqual(posts[0], {
    spec: { target: { labels: ['fast'], client: null }, command: 'make test', timeoutSec: 3600, dryRun: false, meta: { why: 'flaky' } },
    env: { TOKEN: 's3cret', A: '1', B: '2' }, unsetEnv: ['OLD']
  });
  await thub(['rerun', 'A-00001', '--detach']);
  assert.deepEqual(posts[1], { spec: {}, env: {}, unsetEnv: [] });
});

test('thub rerun --edits-env: a tool\'s JSON as is, and never shown when it\'s broken', async (t) => {
  const { thub, posts } = await coordinator(t),
    edits = { spec: { suite: 'x' }, env: { PATH: '/evil', KEY: 'a\nb' }, unsetEnv: [] },
    r = await thub(['rerun', 'A-00001', '--detach', '--json', '--edits-env', 'EDITS'], { EDITS: JSON.stringify(edits) });
  assert.equal(JSON.parse(r.stdout).jobId, 'M-00002');
  assert.deepEqual(posts, [edits]);
  const bad = await thub(['rerun', 'A-00001', '--edits-env', 'EDITS'], { EDITS: '{"env":{"KEY":"s3cret"' });
  assert.equal(bad.code, 4);
  assert.match(bad.stderr, /not valid JSON/);
  assert.doesNotMatch(bad.stderr, /s3cret/);
});

test('thub rerun explains missing values, contradictions and an older Coordinator', async (t) => {
  const missing = await coordinator(t, { rerun: () => [400, { error: 'A-00001 ran with --env TOKEN. Values aren\'t kept once a job ends: give it again' }] }),
    old = await coordinator(t, { rerun: () => [404, { error: 'Not found' }] }),
    [a, b, c] = await Promise.all([
      missing.thub(['rerun', 'A-00001']), old.thub(['rerun', 'A-00001']), old.thub(['rerun', 'A-00001', '--client', 'x', '--any-client'])
    ]);
  assert.match(a.stderr, /TOKEN.*--env NAME\[=value\] \/ --unset-env NAME/);
  assert.match(b.stderr, /can't rerun jobs yet — update it/);
  assert.match(c.stderr, /not both/);
  assert.deepEqual([a.code, b.code, c.code], [4, 4, 4]);
});

test('thub logs prints a finished job\'s whole log; --follow ends with its verdict', async (t) => {
  const { thub } = await coordinator(t),
    [plain, json, follow, unknown] = await Promise.all([
      thub(['logs', 'A-00001']), thub(['logs', 'A-00001', '--json']), thub(['logs', 'A-00001', '--follow', '--json']), thub(['logs', 'A-9', '-f'])
    ]),
    rows = (r) => r.stdout.trimEnd().split('\n');
  assert.equal(plain.code, 0);
  assert.deepEqual([rows(plain).length, rows(plain)[0], rows(plain).at(-1)], [2500, '[runner] line 1', '[runner] line 2500']);
  assert.deepEqual(JSON.parse(rows(json).at(-1)), { event: 'log', ...LINES.at(-1) });
  assert.equal(follow.code, 1);
  assert.equal(rows(follow).length, 2501);
  assert.deepEqual(JSON.parse(rows(follow)[0]), { event: 'log', ...LINES[0] });
  assert.deepEqual(JSON.parse(rows(follow).at(-1)), { event: 'end', state: 'FAILED' });
  assert.equal(unknown.code, 4);
  assert.match(unknown.stderr, /Unknown job/);
});
