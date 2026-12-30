/**
 * @file        packages/agent/src/streaming.js
 * @description Follows a job's live log stream and resolves the CLI's exit code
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

const { exitCodeForJobState, EXIT_CODES } = require('@andrian.yablonskyy/thub-common');

// The Coordinator cancels a --wait job after 2 min without one of these.
const FOLLOW_MS = 30_000,
  FOLLOW_RETRY_MS = 5_000;

/**
 * Tells the Coordinator that this Agent is still waiting for the job, until
 * `signal` aborts: a CI system may destroy the step's container with no stop
 * signal (Bitbucket), and then nothing here can cancel the job.
 */
async function keepFollowing(client, jobId, signal, { everyMs = FOLLOW_MS, retryMs = FOLLOW_RETRY_MS } = {}){
  while (!signal.aborted){
    let waitMs = everyMs;
    try {
      await client.post(`/jobs/${jobId}/follow`, {}, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
    }
    catch (err){
      if ([403, 404].includes(err.status)){
        return; // a Coordinator without this, or not this key's job
      }
      waitMs = retryMs;
    }
    await sleep(waitMs, signal);
  }
}

/**
 * Streams a job's logs until it reaches a terminal state, or the user
 * hits Ctrl-C. Reconnects with exponential backoff and resumes from the
 * last seen `seq` on network drops (§7).
 *
 * In --wait mode (used by CI, §11) Ctrl-C/SIGINT is treated as a cancel
 * request — and so is SIGTERM, which is how GitLab CI, Jenkins and most CI
 * runners stop a canceled step; otherwise it only detaches and the job
 * keeps running (SIGTERM then just ends the Agent, as before). Killed with
 * no signal at all, it's missed by the Coordinator (keepFollowing).
 *
 * `json` (`thub logs --follow --json`): every event as one line of JSON
 * (NDJSON) instead of text, and nothing else on stdout.
 */
async function followJob(client, jobId, { fromSeq = 0, waitMode = false, json = false, print = console.log } = {}){
  let lastEventId = fromSeq,
    finished = false,
    backoffMs = 500;
  const controller = new AbortController(),

    onSigint = async () => {
      if (finished){
        return;
      }
      finished = true;
      controller.abort();
      if (waitMode){
        print('\nReceived cancel signal — canceling job...');
        try {
          await client.post(`/jobs/${jobId}/cancel`);
        }
        catch {
        // best effort — the process is exiting either way
        }
        resolveOnce(EXIT_CODES.CANCELED);
      }
      else {
        if (!json){
          print(`\nDetached. Job keeps running.\nthub status ${jobId}`);
        }
        resolveOnce(EXIT_CODES.DETACHED);
      }
    };

  let resolveOnce;
  const done = new Promise((resolve) => {
    resolveOnce = (code) => {
      finished = true;
      resolve(code);
    };
  });

  process.on('SIGINT', onSigint);
  if (waitMode){
    process.on('SIGTERM', onSigint);
    keepFollowing(client, jobId, controller.signal);
  }

  (async () => {
    while (!finished){
      try {
        await client.streamEvents(`/jobs/${jobId}/logs/stream`, {
          lastEventId,
          signal: controller.signal,
          onEvent: ({ event, id, data }) => {
            if (id){
              lastEventId = id;
            }
            if (json){
              print(JSON.stringify({ event, ...(event === 'log' ? { seq: Number(id) } : {}), ...data }));
              if (event === 'end'){
                resolveOnce(exitCodeForJobState(data.state));
              }
            }
            else if (event === 'log'){
              print(`[${data.stream}] ${data.line}`);
            }
            else if (event === 'state'){
              print(`-- ${data.state}${data.resource ? ' on ' + data.resource : ''} --`);
            }
            else if (event === 'waiting'){
              print(`-- waiting: ${data.reason} --`);
            }
            else if (event === 'end'){
              print(`\nJob finished: ${data.state}`);
              resolveOnce(exitCodeForJobState(data.state));
            }
          }
        });
        if (!finished){
          // Server closed the stream without an `end` event (rare) — retry.
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 10_000);
        }
      }
      catch {
        if (controller.signal.aborted){
          break;
        }
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
  })();

  try {
    return await done;
  }
  finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigint);
    controller.abort();
  }
}

// Resolves after `ms`, or early once `signal` aborts.
function sleep(ms, signal){
  return new Promise((resolve) => {
    const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      },
      timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

module.exports = { followJob, keepFollowing };
