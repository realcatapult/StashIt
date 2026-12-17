// Offline helpers: an extractive summarizer and a fill-in-the-blank quiz maker.
// These need no API key; Claude-powered versions live in ai.js.

const STOP = new Set(
  `a about above after again against all also am an and any are as at be because been before being below between both but by
  can could did do does doing down during each either else etc even ever every few for from further had has have having he her
  here hers herself him himself his how however i if in into is it its itself just let like may me might more most much must my
  myself no nor not now of off often on once only or other our ours ourselves out over own per rather same shall she should since
  so some such than that the their theirs them themselves then there these they this those though through thus to too under
  until up upon us use used using very via was we were what when where whether which while who whom whose why will with within
  without would yet you your yours yourself yourselves one two three first second also e.g i.e page figure fig table chapter
  question answer points point name date class assignment due student`.split(/\s+/),
);

export function splitSentences(text) {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 40 && s.length <= 400 && /[a-z]/.test(s));
}

function words(s) {
  return (s.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || []).filter((w) => !STOP.has(w));
}

function termFrequencies(text) {
  const tf = new Map();
  for (const w of words(text)) tf.set(w, (tf.get(w) || 0) + 1);
  return tf;
}

function rankSentences(text) {
  const sentences = splitSentences(text);
  const tf = termFrequencies(text);
  const max = Math.max(1, ...tf.values());
  return sentences.map((s, i) => {
    const ws = words(s);
    const score = ws.reduce((acc, w) => acc + (tf.get(w) || 0) / max, 0) / Math.sqrt(ws.length + 1);
    // Slight boost for early sentences (intros/definitions) and definitional phrasing.
    const bonus = (i < 5 ? 0.15 : 0) + (/\b(is|are|refers to|defined as|means)\b/i.test(s) ? 0.1 : 0);
    return { s, i, score: score + bonus };
  });
}

export function keyTerms(text, n = 12) {
  const tf = termFrequencies(text);
  return [...tf.entries()]
    .filter(([w, c]) => c > 1 && w.length > 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([w]) => w);
}

export function localSummary(text) {
  if (!text || text.length < 80) {
    return { overview: text || 'No readable text was found in this file.', key_points: [], key_terms: [], likely_test_topics: [] };
  }
  const ranked = rankSentences(text);
  const n = Math.min(8, Math.max(3, Math.round(ranked.length / 12)));
  const top = [...ranked].sort((a, b) => b.score - a.score).slice(0, n).sort((a, b) => a.i - b.i);
  return {
    overview: top.slice(0, 2).map((t) => t.s).join(' '),
    key_points: top.slice(2).map((t) => t.s),
    key_terms: keyTerms(text, 10).map((term) => ({ term, definition: '' })),
    likely_test_topics: [],
  };
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Most common original spelling of a lowercase term (so "europe" shows as "Europe").
function casingMap(text) {
  const counts = new Map();
  for (const w of text.match(/[A-Za-z][A-Za-z'-]{2,}/g) || []) {
    const k = w.toLowerCase();
    const m = counts.get(k) || new Map();
    m.set(w, (m.get(w) || 0) + 1);
    counts.set(k, m);
  }
  return (term) => {
    const m = counts.get(term);
    if (!m) return term;
    // Use lowercase if it ever appears that way; otherwise it's a proper noun, so use its usual spelling.
    if (m.has(term)) return term;
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  };
}

// Build cloze questions: take important sentences, blank out an important term,
// and offer other key terms from the same material as distractors.
export function localQuiz(docs, count = 10) {
  const all = docs.map((d) => d.text || '').join('\n\n');
  const terms = keyTerms(all, 40);
  if (terms.length < 4) return [];
  const cased = casingMap(all);
  const pool = [];
  for (const d of docs) {
    for (const r of rankSentences(d.text || '')) pool.push({ ...r, docId: d.id });
  }
  pool.sort((a, b) => b.score - a.score);

  const questions = [];
  const usedSentences = new Set();
  const usedTerms = new Set();
  for (const cand of pool) {
    if (questions.length >= count) break;
    if (usedSentences.has(cand.s)) continue;
    const lower = cand.s.toLowerCase();
    const term = terms.find((t) => !usedTerms.has(t) && new RegExp(`\\b${escapeRe(t)}\\b`).test(lower));
    if (!term) continue;
    const re = new RegExp(`\\b${escapeRe(term)}\\b`, 'gi');
    const prompt = cand.s.replace(re, '_____');
    usedSentences.add(cand.s);
    usedTerms.add(term);
    const asMcq = questions.length % 3 !== 2; // mix in some typed-answer questions
    if (asMcq) {
      const distractors = shuffle(terms.filter((t) => t !== term)).slice(0, 3);
      questions.push({
        type: 'mcq',
        prompt: `Fill in the blank: ${prompt}`,
        choices: shuffle([term, ...distractors].map(cased)),
        answer: cased(term),
        explanation: `From your notes: “${cand.s}”`,
        sourceDocId: cand.docId,
      });
    } else {
      questions.push({
        type: 'short',
        prompt: `Fill in the blank: ${prompt}`,
        choices: [],
        answer: cased(term),
        explanation: `From your notes: “${cand.s}”`,
        sourceDocId: cand.docId,
      });
    }
  }
  return questions;
}

// Offline one-pager: the strongest points from each file's summary, the shared
// key terms, and any formula-looking lines, condensed to fit one printed page.
export function localOnePager(docs, focus = '') {
  const sections = [];
  const terms = new Map();
  const formulas = [];
  for (const d of docs) {
    const s = d.summary || localSummary(d.text || '');
    const points = [s.overview, ...(s.key_points || [])].filter(Boolean).slice(0, 4);
    if (points.length) sections.push({ heading: d.name.replace(/\.[a-z0-9]+$/i, ''), points });
    for (const t of s.key_terms || []) if (t.definition && !terms.has(t.term.toLowerCase())) terms.set(t.term.toLowerCase(), t);
    for (const line of (d.text || '').split('\n')) {
      const l = line.trim();
      if (l.length > 3 && l.length < 90 && /=/.test(l) && /[a-z0-9]/i.test(l) && formulas.length < 8) formulas.push(l);
    }
  }
  return {
    title: focus ? `${focus} one-pager` : 'One-pager',
    sections,
    key_terms: [...terms.values()].slice(0, 14),
    formulas,
    watch_out: [],
  };
}
