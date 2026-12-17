/**
 * triageResult: a non-SUCCESS status must never discard a finished answer,
 * and cause hints are appended only when the error text actually matches.
 *
 * The motivating incident: jobs whose final tool call timed out were marked
 * exit 3 even though the complete answer was already in payload.response, and
 * the caller's failure protocol ("quote the error, stop") threw the answer
 * away. Non-SUCCESS + non-empty response is now done_with_warnings: exit 0,
 * response on stdout, warning on stderr.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, run, jobIdOf, jobLog, waitForJob, agyCalls } from './helpers.mjs';

const CATALOG_WITHOUT_HYDROGEN = [
  'Fetching available models...',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'gemini-3.7-flash-high\tGemini 3.7 Flash (High)',
  'gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)',
  'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
  'gemini-3.1-pro-low\tGemini 3.1 Pro (Low)',
].join('\n');

describe('done_with_warnings: non-SUCCESS status with a complete response', () => {
  test('foreground (ask): exit 0, response intact on stdout, warning on stderr', () => {
    const sb = sandbox('triage-warn-fg');
    const r = run(sb, ['ask', '--prompt', 'a question'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: 'the full answer, produced before the failure',
    });
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /the full answer, produced before the failure/);
    assert.match(r.stderr, /agy-staff warning: agy reported status ERROR/);
    assert.doesNotMatch(r.stdout, /agy-staff warning/, 'the warning must not pollute the deliverable');
  });

  test('background (research): job ends done, wait exits 0 and prints the response', async () => {
    const sb = sandbox('triage-warn-bg');
    const started = run(sb, ['research', '--prompt', 'a topic'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: 'survey results',
    });
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'done');

    const r = run(sb, ['wait', id]);
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /survey results/);
    assert.match(jobLog(sb, id), /agy-staff warning: agy reported status ERROR/);
  });
});

describe('cause hints are conditional on the error text', () => {
  test('an unrelated error (tool timeout) gets no model/auth/quota hint', () => {
    const sb = sandbox('triage-hint-none');
    const r = run(sb, ['ask', '--prompt', 'a question'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_STDERR: 'grep: process timed out after 30s',
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /grep: process timed out after 30s/, 'the real error must be quoted');
    assert.doesNotMatch(r.stderr, /Likely cause/);
  });

  test('a model-id error gets exactly the model hint', () => {
    const sb = sandbox('triage-hint-model');
    const r = run(sb, ['ask', '--prompt', 'a question'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: '--model gemini-4-hydrogen requires --effort',
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Likely cause: invalid model id/);
    assert.doesNotMatch(r.stderr, /expired auth|exhausted quota/);
  });
});

describe('unsupported model error handling without silent fallback', () => {
  test('foreground (ask) fails clearly on catalog without Hydrogen, reports models, recommends same-effort 3.8-flash-low, and does not retry', () => {
    const sb = sandbox('unsupported-ask');
    const r = run(sb, ['ask', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'invalid model selection (--model "gemini-4-hydrogen-low" --effort ""): model gemini-4-hydrogen-low is not recognized as a known model or custom model in settings',
      FAKE_AGY_MODELS_OUTPUT: CATALOG_WITHOUT_HYDROGEN,
    });
    assert.notEqual(r.code, 0);
    // Actionable failure behavior
    assert.match(r.stderr, /requested model "gemini-4-hydrogen-low"/);
    assert.match(r.stderr, /Available models \(from `agy models`\):/);
    assert.match(r.stderr, /gemini-3\.8-flash-low/);
    assert.match(r.stderr, /Best same-effort compatible recommendation: --model gemini-3\.8-flash-low/);
    assert.match(r.stderr, /Updating agy is preferred to use the latest default \(gemini-4-hydrogen\)/);

    // No automatic retry or silent fallback
    const calls = agyCalls(sb);
    const taskRuns = calls.filter((args) => args.includes('-p'));
    assert.equal(taskRuns.length, 1, 'must only run agy once for the task, no retry');
    assert.ok(!calls.some((args) => args.includes('gemini-3.8-flash-low')), 'must not silently fall back to 3.8');
  });

  test('background job (implement) fails clearly on catalog without Hydrogen, recommending same-effort 3.8-flash-high', async () => {
    const sb = sandbox('unsupported-implement');
    const started = run(sb, ['implement', '--prompt', 'a task'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'model gemini-4-hydrogen-high is not recognized as a known model',
      FAKE_AGY_MODELS_OUTPUT: CATALOG_WITHOUT_HYDROGEN,
    });
    assert.equal(started.code, 0, started.stderr);
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'error');

    const res = run(sb, ['result', id]);
    assert.match(res.stdout, /requested model "gemini-4-hydrogen-high"/);
    assert.match(res.stdout, /Available models \(from `agy models`\):/);
    assert.match(res.stdout, /gemini-3\.8-flash-high/);
    assert.match(res.stdout, /Best same-effort compatible recommendation: --model gemini-3\.8-flash-high/);
    assert.match(res.stdout, /Updating agy is preferred to use the latest default \(gemini-4-hydrogen\)/);

    // Verify wait exit code 3
    const w = run(sb, ['wait', id]);
    assert.equal(w.code, 3);
    assert.match(w.stdout, /Best same-effort compatible recommendation: --model gemini-3\.8-flash-high/);

    // No automatic retry or silent fallback in background execution
    const calls = agyCalls(sb);
    const taskRuns = calls.filter((args) => args.includes('-p'));
    assert.equal(taskRuns.length, 1, 'worker must not automatically retry with another model');
    assert.ok(!calls.some((args) => args.includes('gemini-3.8-flash-high')), 'must not silently fall back to 3.8');
  });

  test('background job (staffer) recommends medium effort gemini-3.8-flash-medium on catalog without Hydrogen', async () => {
    const sb = sandbox('unsupported-staffer');
    const started = run(sb, ['staffer', '--prompt', 'a general task'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-hydrogen-medium',
      FAKE_AGY_MODELS_OUTPUT: CATALOG_WITHOUT_HYDROGEN,
    });
    assert.equal(started.code, 0, started.stderr);
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'error');

    const res = run(sb, ['result', id]);
    assert.match(res.stdout, /requested model "gemini-4-hydrogen-medium"/);
    assert.match(res.stdout, /Best same-effort compatible recommendation: --model gemini-3\.8-flash-medium/);
  });

  test('unsupported xhigh falls back recommendation to high tier when xhigh is absent', () => {
    const sb = sandbox('unsupported-xhigh');
    const r = run(sb, ['ask', '--effort', 'xhigh', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-hydrogen-xhigh',
      FAKE_AGY_MODELS_OUTPUT: CATALOG_WITHOUT_HYDROGEN,
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /requested model "gemini-4-hydrogen-xhigh"/);
    assert.match(r.stderr, /Best same-effort compatible recommendation: --model gemini-3\.8-flash-high/);
  });

  test('unsupported Neon recommends same-effort Carbon/Argon first, and Carbon high when xhigh is absent', () => {
    const sb = sandbox('unsupported-neon');
    const catalogWithoutNeon = [
      'Fetching available models...',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
      'gemini-4-argon-high\tGemini 4 Argon (High)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    ].join('\n');

    const rHigh = run(sb, ['ask', '--model', 'neon', '--effort', 'high', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-neon-high',
      FAKE_AGY_MODELS_OUTPUT: catalogWithoutNeon,
    });
    assert.notEqual(rHigh.code, 0);
    assert.match(rHigh.stderr, /requested model "gemini-4-neon-high"/);
    assert.match(rHigh.stderr, /Best same-effort compatible recommendation: --model gemini-4-carbon-high/);

    const rXhigh = run(sb, ['ask', '--model', 'neon', '--effort', 'xhigh', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-neon-xhigh',
      FAKE_AGY_MODELS_OUTPUT: catalogWithoutNeon,
    });
    assert.notEqual(rXhigh.code, 0);
    assert.match(rXhigh.stderr, /requested model "gemini-4-neon-xhigh"/);
    assert.match(rXhigh.stderr, /Best same-effort compatible recommendation: --model gemini-4-carbon-high/);
  });

  test('retired Argon recommends same-effort Carbon or Neon when Argon is absent from agy models', () => {
    const sb = sandbox('retired-argon');
    const catalogWithoutArgon = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    ].join('\n');

    const rMedium = run(sb, ['ask', '--model', 'argon', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-argon-medium',
      FAKE_AGY_MODELS_OUTPUT: catalogWithoutArgon,
    });
    assert.notEqual(rMedium.code, 0);
    assert.match(rMedium.stderr, /requested model "gemini-4-argon-medium"/);
    assert.match(rMedium.stderr, /Best same-effort compatible recommendation: --model gemini-4-carbon-medium/);

    const rHigh = run(sb, ['ask', '--model', 'argon', '--effort', 'high', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'unknown model: gemini-4-argon-high',
      FAKE_AGY_MODELS_OUTPUT: catalogWithoutArgon,
    });
    assert.notEqual(rHigh.code, 0);
    assert.match(rHigh.stderr, /Best same-effort compatible recommendation: --model gemini-4-neon-high/);
  });

  test('preserves original error and advises running agy models when model discovery fails', () => {
    const sb = sandbox('unsupported-discovery-fail');
    const r = run(sb, ['ask', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: 'model gemini-4-hydrogen-low is not recognized as a known model',
      FAKE_AGY_MODELS_ERROR: 'daemon disconnected: unable to reach model service',
    });
    assert.notEqual(r.code, 0);
    // Original error preserved
    assert.match(r.stderr, /model gemini-4-hydrogen-low is not recognized as a known model/);
    assert.match(r.stderr, /daemon disconnected/);
    // Advise running agy models and updating agy
    assert.match(r.stderr, /run `agy models`/i);
    assert.match(r.stderr, /Updating agy is preferred/);
  });

  test('does not misclassify auth, quota, network, or unrelated errors', () => {
    const sb = sandbox('no-misclassify');

    // Auth error
    const rAuth = run(sb, ['ask', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: '401 Unauthorized: Invalid credentials',
    });
    assert.notEqual(rAuth.code, 0);
    assert.match(rAuth.stderr, /expired auth/);
    assert.doesNotMatch(rAuth.stderr, /Best same-effort compatible recommendation/);
    assert.doesNotMatch(rAuth.stderr, /Available models/);

    // Quota error
    const rQuota = run(sb, ['ask', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_ERROR: '429 ResourceExhausted: Quota exceeded for project',
    });
    assert.notEqual(rQuota.code, 0);
    assert.match(rQuota.stderr, /exhausted quota/);
    assert.doesNotMatch(rQuota.stderr, /Best same-effort compatible recommendation/);

    // Unrelated error
    const rUnrelated = run(sb, ['ask', '--prompt', 'hello'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: '',
      FAKE_AGY_STDERR: 'fatal error: memory allocation failed in subshell',
    });
    assert.notEqual(rUnrelated.code, 0);
    assert.doesNotMatch(rUnrelated.stderr, /Best same-effort compatible recommendation/);
    assert.doesNotMatch(rUnrelated.stderr, /Available models/);
  });
});

describe('denied_actions: headless auto-denial hidden behind status SUCCESS', () => {
  const DENIED = JSON.stringify([{ action: 'read_file', display_name: 'ReadFile' }]);

  test('non-empty response + denied_actions: exit 0, response intact, warning on stderr', () => {
    const sb = sandbox('triage-denied-warn');
    const r = run(sb, ['ask', '--prompt', 'a question'], {
      FAKE_AGY_RESPONSE: 'partial answer',
      FAKE_AGY_DENIED: DENIED,
    });
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /partial answer/);
    assert.match(r.stderr, /auto-denied tool call\(s\) \[ReadFile\]/);
    assert.doesNotMatch(r.stdout, /auto-denied/, 'the warning must not pollute the deliverable');
  });

  test('no denied_actions field: no warning', () => {
    const sb = sandbox('triage-denied-none');
    const r = run(sb, ['ask', '--prompt', 'a question']);
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stderr, /auto-denied/);
  });

  test('empty response + denied_actions: job errors and names the denied tool', async () => {
    const sb = sandbox('triage-denied-empty');
    const started = run(sb, ['staffer', '--prompt', 'a task'], { FAKE_AGY_RESPONSE: '', FAKE_AGY_DENIED: DENIED });
    assert.equal(started.code, 0, started.stderr);
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'error');
    const res = run(sb, ['result', id]);
    assert.match(res.stdout, /agy returned an empty response/);
    assert.match(res.stdout, /agy auto-denied tool call\(s\): ReadFile\./);
  });

  test('background non-empty response + denied_actions: retains events and replays warning on wait/result/observe', async () => {
    const sb = sandbox('triage-denied-bg');
    const started = run(sb, ['research', '--restricted', '--prompt', 'inspect repo'], {
      FAKE_AGY_RESPONSE: 'partial research answer',
      FAKE_AGY_DENIED: DENIED,
    });
    assert.equal(started.code, 0, started.stderr);
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'done');

    const job = JSON.parse(run(sb, ['status', id]).stdout);
    assert.equal(job.warnings, true);
    assert.deepEqual(job.agy.denied_actions, ['ReadFile']);
    assert.equal(fs.existsSync(job.events_file), true, 'raw events must be retained when tool calls were denied');

    for (const command of ['wait', 'result']) {
      const r = run(sb, [command, id]);
      assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /partial research answer/);
      assert.doesNotMatch(r.stdout, /auto-denied|native_result/, 'warnings must not pollute the deliverable');
      assert.match(r.stderr, /auto-denied tool call\(s\) \[ReadFile\]/);
      assert.match(r.stderr, /"denied_actions":\["ReadFile"\]/);
    }

    const observed = run(sb, ['observe', id]);
    assert.equal(observed.code, 0, observed.stderr);
    assert.equal(observed.stderr, '');
    assert.deepEqual(JSON.parse(observed.stdout).agy.denied_actions, ['ReadFile']);
    assert.ok(Buffer.byteLength(observed.stdout) <= 8192);

    // Publish-before-registry race: terminal sidecar must still propagate warnings & denied_actions.
    const stateFile = path.join(sb.repo, '.agy-staff', 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.jobs[0].status = 'running';
    delete state.jobs[0].warnings;
    delete state.jobs[0].agy;
    fs.writeFileSync(stateFile, JSON.stringify(state));

    assert.deepEqual(JSON.parse(run(sb, ['observe', id]).stdout).agy.denied_actions, ['ReadFile']);
    const raced = run(sb, ['result', id]);
    assert.match(raced.stderr, /auto-denied tool call\(s\) \[ReadFile\]/);
    assert.match(raced.stderr, /"denied_actions":\["ReadFile"\]/);
  });

  test('background empty denied_actions array stays warning-free and cleans up raw events', async () => {
    const sb = sandbox('triage-denied-bg-empty-arr');
    const started = run(sb, ['research', '--prompt', 'inspect repo'], {
      FAKE_AGY_RESPONSE: 'complete answer',
      FAKE_AGY_DENIED: '[]',
    });
    assert.equal(started.code, 0, started.stderr);
    const id = jobIdOf(started.stdout);
    assert.equal(await waitForJob(sb, id), 'done');

    const job = JSON.parse(run(sb, ['status', id]).stdout);
    assert.equal(job.warnings, false);
    assert.equal(job.agy.denied_actions, undefined);
    assert.equal(fs.existsSync(job.events_file), false);

    const collected = run(sb, ['wait', id]);
    assert.equal(collected.code, 0);
    assert.equal(collected.stderr, '');
  });

  test('non-SUCCESS status + non-empty response + denied_actions surfaces denied tools on stderr', () => {
    const sb = sandbox('triage-denied-error-partial');
    const r = run(sb, ['ask', '--prompt', 'a question'], {
      FAKE_AGY_STATUS: 'ERROR',
      FAKE_AGY_RESPONSE: 'partial answer',
      FAKE_AGY_DENIED: DENIED,
    });
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /partial answer/);
    assert.match(r.stderr, /agy auto-denied tool call\(s\): ReadFile/);
    assert.match(r.stderr, /"denied_actions":\["ReadFile"\]/);
  });
});
