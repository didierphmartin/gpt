import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const S = createRequire(import.meta.url)('../assets/js/skill-steps.js');

test('stepDone: the step\'s own script exited 0', () => assert.equal(
  S.stepDone({ hasScripts: true, usesMcp: false, stepDir: 'docx', calls: [{ dir_name: 'docx', exitCode: 0 }], finalFailed: false }), true));
test('stepDone: a call without dir_name counts as the step\'s', () => assert.equal(
  S.stepDone({ hasScripts: true, usesMcp: false, stepDir: 'docx', calls: [{ exitCode: 0 }], finalFailed: false }), true));
test('stepDone: only a checked skill\'s script ran -> not done', () => assert.equal(
  S.stepDone({ hasScripts: true, usesMcp: false, stepDir: 'docx', calls: [{ dir_name: 'pdf', exitCode: 0 }], finalFailed: false }), false));
test('stepDone: the step\'s script exited 1 -> not done', () => assert.equal(
  S.stepDone({ hasScripts: true, usesMcp: false, stepDir: 'docx', calls: [{ dir_name: 'docx', exitCode: 1 }], finalFailed: false }), false));
test('stepDone: no calls at all -> not done', () => assert.equal(
  S.stepDone({ hasScripts: true, usesMcp: false, stepDir: 'docx', calls: [], finalFailed: false }), false));
test('stepDone: a uses-mcp step is done when the reply did not fail', () => {
  assert.equal(S.stepDone({ hasScripts: true, usesMcp: true, stepDir: 'm', calls: [], finalFailed: false }), true);
  assert.equal(S.stepDone({ hasScripts: true, usesMcp: true, stepDir: 'm', calls: [], finalFailed: true }), false);
});
test('stepDone: a scripts-less step is done when the reply did not fail', () => {
  assert.equal(S.stepDone({ hasScripts: false, usesMcp: false, stepDir: 'w', calls: [], finalFailed: false }), true);
  assert.equal(S.stepDone({ hasScripts: false, usesMcp: false, stepDir: 'w', calls: [], finalFailed: true }), false);
});

test('stepAttempted: the step\'s own script was called, whatever its exit', () => {
  assert.equal(S.stepAttempted({ stepDir: 'docx', calls: [] }), false);
  assert.equal(S.stepAttempted({ stepDir: 'docx', calls: [{ dir_name: 'pdf', exitCode: 0 }] }), false);
  assert.equal(S.stepAttempted({ stepDir: 'docx', calls: [{ dir_name: 'docx', exitCode: 1 }] }), true);
  assert.equal(S.stepAttempted({ stepDir: 'docx', calls: [{ exitCode: 2 }] }), true);
});

test('stepError and stepLog', () => {
  assert.equal(S.stepError(2, 'layout', 'x'), 'Error: step 2 (layout): x');
  assert.equal(S.stepLog(1, 2, 'html'), 'step 1/2 html');
});

test('discoverResult: a catalogue skill returns its SKILL.md body', () => {
  const r = S.discoverResult({ catalogue: [{ dir_name: 'pdf', content: '# PDF body' }], stepDir: 'docx', dirName: 'pdf' });
  assert.equal(r.success, true);
  assert.equal(r.dir_name, 'pdf');
  assert.equal(r.skill_md, '# PDF body');
});
test('discoverResult: an unknown dir_name is an error result', () => {
  const r = S.discoverResult({ catalogue: [{ dir_name: 'pdf', content: 'x' }], stepDir: null, dirName: 'nope' });
  assert.equal(r.success, false);
  assert.match(r.error, /nope/);
  assert.match(r.error, /pdf/);
});
test('discoverResult: the step\'s own skill is already loaded, not replaced', () => {
  const r = S.discoverResult({ catalogue: [], stepDir: 'docx', dirName: 'docx' });
  assert.equal(r.success, true);
  assert.equal(r.skill_md, undefined);
});

test('stepFailReason: the last own script failure, or never run', () => {
  assert.equal(S.stepFailReason({ stepDir: 'docx', calls: [] }), 'its script was not run');
  assert.equal(S.stepFailReason({ stepDir: 'docx', calls: [{ dir_name: 'pdf', exitCode: 0 }] }), 'its script was not run');
  assert.equal(S.stepFailReason({ stepDir: 'docx', calls: [{ dir_name: 'docx', exitCode: 1, stderr: 'boom' }] }), 'script exited 1: boom');
  assert.equal(S.stepFailReason({ stepDir: 'docx', calls: [{ exitCode: 2 }] }), 'script exited 2');
});

test('runOwner: only a checked skill\'s dir_name is kept; anything else is the step\'s own run', () => {
  const cat = new Set(['pdf']);
  assert.equal(S.runOwner('pdf', cat, 'docx'), 'pdf');
  assert.equal(S.runOwner('docx', cat, 'docx'), null);
  assert.equal(S.runOwner(undefined, cat, 'docx'), null);
  // the single-skill tool has no dir_name enum: a model naming another folder (or the leaf of a grouped skill) is the step's
  assert.equal(S.runOwner('GEO/geo-report', cat, 'html'), null);
  assert.equal(S.runOwner('pdf', cat, 'pdf'), null);
});
