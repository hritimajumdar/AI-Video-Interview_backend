'use strict';

const key = () => process.env.VISION_API_KEY || process.env.OPENAI_API_KEY;
const available = () => Boolean(key());

const instructions = require('../../prompt/screenAnalysis');

// images are consecutive screenshots, oldest first.
async function analyze(images, context, demo, signal) {
  if (demo) {
    const first = !context.steps.length;
    return {
      view: 'editor',
      observation: first ? 'Simulated · Added offset pagination' : 'Simulated · Reviewing query results',
      action: first ? 'Simulated · Wrote the query' : null,
      summary: 'Fixture only · The sample API uses LIMIT and OFFSET.',
      question: first ? 'How would a large offset affect query performance?' : null,
    };
  }
  const base = (process.env.VISION_API_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const response = await fetch(base + '/chat/completions', {
    method: 'POST',
    signal,
    headers: { Authorization: 'Bearer ' + key(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.VISION_MODEL || 'gpt-4.1-mini',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: instructions },
        {
          role: 'user',
          content: [
            { type: 'text', text: JSON.stringify(context) },
            ...images.map((image) => ({
              type: 'image_url',
              image_url: { url: 'data:image/jpeg;base64,' + image.toString('base64') },
            })),
          ],
        },
      ],
    }),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    const quota =
      failure?.error?.type === 'insufficient_quota' ||
      ['insufficient_quota', 'credit_balance_exhausted'].includes(failure?.error?.code);
    if (quota || [401, 403, 404].includes(response.status)) {
      const message = quota
        ? 'Vision credits exhausted. Restore credits or use simulation.'
        : 'Vision provider rejected the credentials or model. Check backend settings.';
      throw Object.assign(new Error(message), { permanent: true });
    }
    throw new Error('Provider rejected request');
  }
  const data = JSON.parse((await response.json()).choices[0].message.content);
  if (!data?.observation?.trim() || !data.summary?.trim()) throw new Error('Missing observation');
  const question = typeof data.question === 'string' ? data.question.trim() : '';
  return {
    view: ['editor', 'empty_editor', 'terminal', 'interview', 'other', 'unclear'].includes(data.view) ? data.view : 'unclear',
    observation: data.observation.slice(0, 600),
    action: typeof data.action === 'string' ? data.action.trim().slice(0, 400) || null : null,
    summary: data.summary.slice(0, 1200),
    question: question.endsWith('?') && question.length <= 320 ? question : null,
  };
}

module.exports = { analyze, available };
