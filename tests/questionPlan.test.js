'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildQuestionPlan } = require('../src/prompt/aiVideoQuestions');

const exercise = [
  'For the practical task, please share a sample editor window. You can decline or stop sharing anytime.',
  'Write a function to find duplicate numbers in an array.',
  'The practical task is complete. Please stop sharing your screen.',
];
const bank = ['Q1?', 'Q2?', ...exercise, 'Q3?', 'Q4?', 'Q5?', 'Q6?', 'Q7?'];

test('rotation keeps the screen exercise whole and in order for every candidate', () => {
  const plans = new Set();
  for (const items of [bank, bank.map((text) => ({ text, indicatorKey: 'A' }))]) {
    for (let i = 0; i < 50; i += 1) {
      const { questions } = buildQuestionPlan({ bank: items, candidateId: `c${i}` });
      assert.equal(questions.length, 6);
      const at = questions.indexOf(exercise[0]);
      assert.deepEqual(questions.slice(at, at + 3), exercise);
      assert.deepEqual(questions, bank.filter((q) => questions.includes(q)));
      plans.add(questions.join());
    }
  }
  assert.ok(plans.size > 1, 'other questions still rotate');
});

test('banks without a screen exercise keep the existing rotation', () => {
  const plain = Array.from({ length: 10 }, (_, i) => `Q${i}?`);
  assert.equal(buildQuestionPlan({ bank: plain, candidateId: 'c' }).questions.length, 6);
});
