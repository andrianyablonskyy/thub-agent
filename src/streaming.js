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

/**
 * Streams a job's logs until it reaches a terminal state, or the user
 * hits Ctrl-C. Reconnects with exponential backoff and resumes from the
 * last seen `seq` on network drops (§7).
 *
 * In --wait mode (used by CI, §11) Ctrl-C/SIGINT is treated as a cancel
 * request — and so is SIGTERM, which is how GitLab CI, Jenkins and most CI
 * runners stop a canceled step; otherwise it only detaches and the job
 * keeps running (SIGTERM then just ends the Agent, as before).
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

function sleep(ms){
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { followJob };
