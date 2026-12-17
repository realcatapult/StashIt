// Claude-powered summaries and practice tests.
// The user's own API key is kept in this browser (IndexedDB) and sent only to api.anthropic.com.
import Anthropic from '@anthropic-ai/sdk';


// Models that support the server-side refusal fallback.
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

function client(apiKey) {
  // dangerouslyAllowBrowser: this is a bring-your-own-key app; the key never leaves the user's browser
  // except to go to Anthropic. Never ship a shared key in a site like this.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
}

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overview', 'key_points', 'key_terms', 'likely_test_topics'],
  properties: {
    overview: { type: 'string', description: '2-4 sentence plain-language overview of the assignment.' },
    key_points: { type: 'array', items: { type: 'string' } },
    key_terms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'definition'],
        properties: { term: { type: 'string' }, definition: { type: 'string' } },
      },
    },
    likely_test_topics: { type: 'array', items: { type: 'string' } },
  },
};

const QUIZ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'questions'],
  properties: {
    title: { type: 'string' },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'prompt', 'choices', 'answer', 'explanation', 'source_index'],
        properties: {
          type: { type: 'string', enum: ['mcq', 'tf', 'short'] },
          prompt: { type: 'string' },
          choices: { type: 'array', items: { type: 'string' } },
          answer: { type: 'string' },
          explanation: { type: 'string' },
          source_index: { type: 'integer', description: 'Index of the <document> the question is based on.' },
        },
      },
    },
  },
};

async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Turn a stored doc into content blocks. Docs with extracted text are sent as text;
// PDFs with no text layer (scans) are sent as the PDF itself so Claude can read the pages.
async function docBlocks(doc, index) {
  if (doc.text && doc.text.trim().length > 20) {
    return [{ type: 'text', text: `<document index="${index}" name="${doc.name}">\n${doc.text}\n</document>` }];
  }
  if (doc.kind === 'pdf' && doc.blob) {
    return [
      { type: 'text', text: `Document ${index} ("${doc.name}") is attached as a PDF:` },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: await blobToBase64(doc.blob) } },
    ];
  }
  if (doc.kind === 'image' && doc.blob && /^image\/(png|jpeg|gif|webp)$/.test(doc.blob.type)) {
    return [
      { type: 'text', text: `Document ${index} ("${doc.name}") is attached as an image:` },
      { type: 'image', source: { type: 'base64', media_type: doc.blob.type, data: await blobToBase64(doc.blob) } },
    ];
  }
  return [];
}

async function callJSON({ apiKey, model, system, content, schema }) {
  const params = {
    model,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema } },
  };
  let response;
  try {
    if (FALLBACK_MODELS.has(model)) {
      // If a safety classifier declines, the API re-runs the request on a fallback model.
      response = await client(apiKey).beta.messages.create({
        ...params,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } else {
      response = await client(apiKey).messages.create(params);
    }
  } catch (err) {
    throw new Error(friendlyError(err));
  }
  if (response.stop_reason === 'refusal') {
    throw new Error('Claude declined to process this material. Try the offline mode instead.');
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('The response was cut off. Try fewer documents or fewer questions.');
  }
  const text = response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Claude returned an unexpected response. Please try again.');
  }
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Your API key was rejected. Check it in Settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key does not have access to that model.';
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited by the API. Wait a moment and try again.';
  if (err instanceof Anthropic.BadRequestError) return `The request was rejected: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API. Check your connection.';
  if (err instanceof Anthropic.APIError) return `Claude API error (${err.status ?? 'unknown'}): ${err.message}`;
  return String(err?.message || err);
}

export async function aiSummary({ apiKey, model, doc }) {
  const blocks = await docBlocks(doc, 0);
  if (!blocks.length) throw new Error('This file has no readable text to summarize.');
  return callJSON({
    apiKey,
    model,
    schema: SUMMARY_SCHEMA,
    system:
      'You help a student build a study stash from their past assignments. Summarize the assignment so it is useful ' +
      'for test review later: what it covered, the core ideas and methods, important terms with short definitions, ' +
      'and the topics most likely to show up on a test. Be accurate to the document; do not invent content.',
    content: [...blocks, { type: 'text', text: 'Summarize this assignment for future test review.' }],
  });
}

export async function aiQuiz({ apiKey, model, docs, count, types, difficulty }) {
  const content = [];
  for (let i = 0; i < docs.length; i++) content.push(...(await docBlocks(docs[i], i)));
  if (!content.length) throw new Error('None of the selected files have readable content.');
  const typeNames = { mcq: 'multiple choice (4 choices)', tf: 'true/false', short: 'short answer' };
  content.push({
    type: 'text',
    text:
      `Write a ${difficulty} practice test with exactly ${count} questions based on the documents above. ` +
      `Use these question types: ${types.map((t) => typeNames[t]).join(', ')}. ` +
      'Rules: for mcq, give 4 choices and set answer to the exact text of the correct choice. ' +
      'For tf, set choices to ["True","False"] and answer to "True" or "False". ' +
      'For short, leave choices empty and give a concise model answer. ' +
      'Each explanation should say briefly why the answer is right. Spread questions across the documents and ' +
      'test understanding, not trivia. Give the test a short descriptive title.',
  });
  const out = await callJSON({
    apiKey,
    model,
    schema: QUIZ_SCHEMA,
    system:
      'You are a teacher writing practice tests from a student\u2019s own past assignments so they can review ' +
      'for an upcoming exam. Questions must be answerable from the provided material.',
    content,
  });
  return {
    title: out.title,
    questions: out.questions.map((q) => ({
      type: q.type,
      prompt: q.prompt,
      choices: q.type === 'tf' ? ['True', 'False'] : q.choices,
      answer: q.answer,
      explanation: q.explanation,
      sourceDocId: docs[q.source_index]?.id ?? null,
    })),
  };
}

const ONEPAGER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'sections', 'key_terms', 'formulas', 'watch_out'],
  properties: {
    title: { type: 'string' },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['heading', 'points'],
        properties: { heading: { type: 'string' }, points: { type: 'array', items: { type: 'string' } } },
      },
    },
    key_terms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'definition'],
        properties: { term: { type: 'string' }, definition: { type: 'string' } },
      },
    },
    formulas: { type: 'array', items: { type: 'string' } },
    watch_out: { type: 'array', items: { type: 'string' } },
  },
};

export async function aiOnePager({ apiKey, model, docs, focus }) {
  const content = [];
  for (let i = 0; i < docs.length; i++) content.push(...(await docBlocks(docs[i], i)));
  if (!content.length) throw new Error('None of the selected files have readable content.');
  content.push({
    type: 'text',
    text:
      `Make a one-page study sheet from the documents above${focus ? `, focused on: ${focus}` : ''}. ` +
      'It must fit on a single printed page, so be dense and selective: about 350-550 words in total. ' +
      'Group the material into 3-6 topic sections with short, concrete bullet points (facts, steps, relationships, examples). ' +
      'Add the key terms with one-line definitions, any formulas or equations exactly as written (empty if none), ' +
      'and watch_out: common mistakes or easily confused ideas (empty if none). Give it a short title.',
  });
  return callJSON({
    apiKey,
    model,
    schema: ONEPAGER_SCHEMA,
    system:
      'You condense a student\u2019s own past assignments into a one-page review sheet they can study from the night ' +
      'before a test. Only use what the documents support.',
    content,
  });
}
