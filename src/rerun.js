/**
 * @file        packages/agent/src/rerun.js
 * @description thub rerun: its options (or a tool's JSON, --edits-env) -> the changes the Coordinator applies (README §7.3)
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

const { parseEnvList, EXIT_CODES } = require('@andrian.yablonskyy/thub-common'),
  { parseDurationSec } = require('./duration');

function usageError(message){
  return Object.assign(new Error(message), { status: EXIT_CODES.USAGE });
}

// {spec, env, unsetEnv}: only what was asked to change. Lists (--arg,
// --label, --download-file) replace the job's; --meta adds to it.
function rerunChanges(opts, environ = process.env){
  if (opts.editsEnv){
    return changesFromEnv(opts.editsEnv, environ);
  }
  if (opts.label.length && opts.anyLabel){
    throw usageError('Give --label or --any-label, not both');
  }
  if (opts.client && opts.anyClient){
    throw usageError('Give --client or --any-client, not both');
  }
  const badUrl = opts.downloadFile.find((url) => !/^https?:\/\//i.test(url));
  if (badUrl){
    throw usageError(`--download-file ${badUrl}: must be an http(s) URL`);
  }
  let env;
  try {
    env = parseEnvList(opts.env, environ);
  }
  catch (err){
    throw usageError(err.message);
  }

  const target = {
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      ...(opts.label.length || opts.anyLabel ? { labels: [...new Set(opts.label)] } : {}),
      ...(opts.client || opts.anyClient ? { client: opts.client || null } : {})
    },
    meta = Object.fromEntries(opts.meta.map((kv) => kv.split(/=(.*)/s).slice(0, 2))),
    spec = {
      ...(Object.keys(target).length ? { target } : {}),
      ...(opts.command !== undefined ? { command: opts.command } : {}),
      ...(opts.arg.length ? { args: opts.arg } : {}),
      ...(opts.downloadFile.length ? { downloads: opts.downloadFile.map((url) => ({ url })) } : {}),
      ...(opts.suite !== undefined ? { suite: opts.suite } : {}),
      ...(opts.timeout !== undefined ? { timeoutSec: parseDurationSec(opts.timeout) } : {}),
      ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
      ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
      ...(Object.keys(meta).length ? { meta } : {})
    };
  return { spec, env, unsetEnv: opts.unsetEnv };
}

function changesFromEnv(name, environ){
  if (environ[name] === undefined){
    throw usageError(`--edits-env ${name}: not set`);
  }
  try {
    return JSON.parse(environ[name]);
  }
  catch {
    // Never the text itself: it holds the job's secrets.
    throw usageError(`--edits-env ${name}: not valid JSON`);
  }
}

module.exports = { rerunChanges };
