import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyEvidence, evidenceNote, topScoreOf, GUARD_THRESHOLDS } from '../retrieval-guard.js';

test('zones follow the thresholds, boundaries go up', () => {
  assert.equal(classifyEvidence(0.45).zone, 'low');
  assert.equal(classifyEvidence(0.5999).zone, 'low');
  assert.equal(classifyEvidence(GUARD_THRESHOLDS.low).zone, 'mid');
  assert.equal(classifyEvidence(0.703).zone, 'mid');   // the A/B test failure scored 0.703
  assert.equal(classifyEvidence(0.695).zone, 'mid');   // the MLOps failure scored 0.695
  assert.equal(classifyEvidence(GUARD_THRESHOLDS.high).zone, 'high');
  assert.equal(classifyEvidence(0.88).zone, 'high');
});

test('unknown input fails open', () => {
  for (const bad of [null, undefined, NaN, 'x']) assert.equal(classifyEvidence(bad).zone, 'unknown');
  assert.equal(evidenceNote('unknown'), '');
  assert.equal(evidenceNote('high'), '');
});

test('low and mid zones add a note that says what to do', () => {
  assert.match(evidenceNote('low'), /only help with questions about him/);
  assert.match(evidenceNote('mid'), /do not have it/);
});

test('topScoreOf separates "nothing above the floor" from "the query failed"', () => {
  assert.equal(topScoreOf([]), 0);
  assert.equal(topScoreOf([{ score: 0.71 }, { score: 0.5 }]), 0.71);
  assert.equal(topScoreOf(null), null);
  assert.equal(classifyEvidence(topScoreOf([])).zone, 'low');
  assert.equal(classifyEvidence(topScoreOf(null)).zone, 'unknown');
});
