import './style.css';
import { db, uid, getSetting, setSetting, exportAll, importAll } from './db.js';
import { extractText, kindOf } from './extract.js';
import { localSummary, localQuiz } from './local.js';
import { MODELS, DEFAULT_MODEL } from './models.js';

// The Claude SDK is only downloaded when an AI feature is first used.
const loadAI = () => import('./ai.js');

// ---------------------------------------------------------------- state
const COLORS = ['#e4572e', '#2e86ab', '#f2a541', '#3bb273', '#7768ae', '#e15a97', '#1b998b', '#8a6d3b'];
const state = {
  classes: [],
  docs: [],
  tests: [],
  settings: { apiKey: '', model: DEFAULT_MODEL },
  search: '',
  openDocId: null,
  docTab: 'summary',
  busy: new Set(), // ids of docs/tests with work in progress
  attempt: null, // in-progress answers for the test being taken
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const classById = (id) => state.classes.find((c) => c.id === id);
const docById = (id) => state.docs.find((d) => d.id === id);
const testById = (id) => state.tests.find((t) => t.id === id);
const hasAI = () => !!state.settings.apiKey;

// ---------------------------------------------------------------- routing
function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 't' && parts[1]) return { view: 'test', id: parts[1] };
  if (parts[0] === 'c' && parts[1]) return { view: 'class', id: parts[1], tab: parts[2] || 'files' };
  if (parts[0] === 'unsorted') return { view: 'class', id: 'unsorted', tab: parts[1] || 'files' };
  return { view: 'class', id: 'all', tab: parts[0] === 'tests' || parts[0] === 'review' ? parts[0] : 'files' };
}
function classHash(id, tab = 'files') {
  const t = tab === 'files' ? '' : `/${tab}`;
  if (id === 'all') return `#/${tab === 'files' ? '' : tab}`;
  if (id === 'unsorted') return `#/unsorted${t}`;
  return `#/c/${id}${t}`;
}
function scopeDocs(id) {
  if (id === 'all') return state.docs;
  if (id === 'unsorted') return state.docs.filter((d) => !d.classId || !classById(d.classId));
  return state.docs.filter((d) => d.classId === id);
}
function scopeTests(id) {
  if (id === 'all') return state.tests;
  if (id === 'unsorted') return state.tests.filter((t) => !t.classId);
  return state.tests.filter((t) => t.classId === id);
}
function scopeName(id) {
  if (id === 'all') return 'All files';
  if (id === 'unsorted') return 'Unsorted';
  return classById(id)?.name ?? 'Unknown class';
}

// ---------------------------------------------------------------- toasts
function toast(msg, kind = 'info', ms = 3500) {
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}

// ---------------------------------------------------------------- data ops
async function load() {
  const [classes, docs, tests] = await Promise.all([db.all('classes'), db.all('docs'), db.all('tests')]);
  state.classes = classes.sort((a, b) => a.createdAt - b.createdAt);
  state.docs = docs.sort((a, b) => b.addedAt - a.addedAt);
  state.tests = tests.sort((a, b) => b.createdAt - a.createdAt);
  state.settings.apiKey = await getSetting('apiKey', '');
  state.settings.model = await getSetting('model', DEFAULT_MODEL);
}

async function createClass(name) {
  name = name.trim();
  if (!name) return null;
  const c = { id: uid(), name, color: COLORS[state.classes.length % COLORS.length], createdAt: Date.now() };
  await db.put('classes', c);
  state.classes.push(c);
  return c;
}

async function saveDoc(doc) {
  await db.put('docs', doc);
  const i = state.docs.findIndex((d) => d.id === doc.id);
  if (i >= 0) state.docs[i] = doc;
  else state.docs.unshift(doc);
}

async function saveTest(test) {
  await db.put('tests', test);
  const i = state.tests.findIndex((t) => t.id === test.id);
  if (i >= 0) state.tests[i] = test;
  else state.tests.unshift(test);
}

async function addFiles(files, classId) {
  const list = [...files].filter((f) => f.size > 0);
  if (!list.length) return;
  const target = classId && classById(classId) ? classId : null;
  toast(`Stashing ${list.length} file${list.length > 1 ? 's' : ''}…`);
  let added = 0;
  for (const file of list) {
    const { kind, text, pages, error } = await extractText(file);
    const doc = {
      id: uid(),
      classId: target,
      name: file.name,
      kind,
      mime: file.type,
      size: file.size,
      blob: file,
      text: text || '',
      pages: pages || null,
      extractError: error || null,
      addedAt: Date.now(),
      notes: '',
      summary: text && text.length > 80 ? { ...localSummary(text), source: 'quick', at: Date.now() } : null,
    };
    await saveDoc(doc);
    added++;
    render();
  }
  const where = target ? classById(target).name : 'Unsorted';
  toast(`Added ${added} file${added > 1 ? 's' : ''} to ${where}`, 'ok');
}

async function moveDoc(docId, classId) {
  const doc = docById(docId);
  if (!doc) return;
  doc.classId = classId && classById(classId) ? classId : null;
  await saveDoc(doc);
  toast(`Moved “${doc.name}” to ${doc.classId ? classById(doc.classId).name : 'Unsorted'}`, 'ok');
  render();
}

async function deleteDoc(id) {
  const doc = docById(id);
  if (!doc || !confirm(`Delete “${doc.name}”? This can't be undone.`)) return false;
  await db.del('docs', id);
  state.docs = state.docs.filter((d) => d.id !== id);
  return true;
}

async function deleteClass(id) {
  const c = classById(id);
  if (!c) return;
  const n = scopeDocs(id).length;
  if (!confirm(`Delete the class “${c.name}”?${n ? ` Its ${n} file(s) will move to Unsorted.` : ''}`)) return;
  for (const d of scopeDocs(id)) {
    d.classId = null;
    await db.put('docs', d);
  }
  for (const t of scopeTests(id)) {
    t.classId = null;
    await db.put('tests', t);
  }
  await db.del('classes', id);
  state.classes = state.classes.filter((x) => x.id !== id);
  location.hash = '#/';
  render();
}

async function summarize(docId, mode) {
  const doc = docById(docId);
  if (!doc) return;
  if (mode === 'quick') {
    doc.summary = { ...localSummary(doc.text), source: 'quick', at: Date.now() };
    await saveDoc(doc);
    render();
    return;
  }
  if (!hasAI()) return openSettings('Add your Claude API key to write AI summaries.');
  state.busy.add(docId);
  render();
  try {
    const { aiSummary } = await loadAI();
    const s = await aiSummary({ apiKey: state.settings.apiKey, model: state.settings.model, doc });
    doc.summary = { ...s, source: 'claude', at: Date.now() };
    await saveDoc(doc);
    toast('Summary ready', 'ok');
  } catch (err) {
    toast(err.message, 'error', 6000);
  } finally {
    state.busy.delete(docId);
    render();
  }
}

// ---------------------------------------------------------------- rendering
const ICONS = {
  pdf: 'PDF',
  docx: 'DOC',
  text: 'TXT',
  image: 'IMG',
  other: 'FILE',
};

function renderSidebar(r) {
  const activeId = r.view === 'class' ? r.id : testById(r.id)?.classId || 'none';
  const navItem = (id, label, count, color) => `
    <a class="nav-item ${activeId === id ? 'active' : ''}" href="${classHash(id)}" data-drop="${id}">
      <span class="dot" style="${color ? `background:${color}` : ''}"></span>
      <span class="nav-label">${esc(label)}</span>
      <span class="count">${count}</span>
    </a>`;
  return `
    <div class="brand"><span class="brand-mark">S</span><span>StashIt</span></div>
    <nav>
      ${navItem('all', 'All files', state.docs.length, '#f6f1e7')}
      ${navItem('unsorted', 'Unsorted', scopeDocs('unsorted').length, '#b9b1a1')}
    </nav>
    <div class="nav-heading">Classes</div>
    <nav class="class-list">
      ${state.classes.map((c) => navItem(c.id, c.name, scopeDocs(c.id).length, c.color)).join('') || '<p class="muted small pad">No classes yet.</p>'}
    </nav>
    <form class="new-class" id="new-class-form">
      <input name="name" placeholder="+ New class (e.g. BIO 101)" maxlength="60" autocomplete="off" />
    </form>
    <div class="sidebar-foot">
      <button class="link-btn" data-action="guide">? Getting started</button>
      <button class="link-btn" data-action="settings">⚙ Settings &amp; backup</button>
      <span class="ai-pill ${hasAI() ? 'on' : ''}">${hasAI() ? 'Claude on' : 'Offline mode'}</span>
    </div>`;
}

function docCard(d) {
  const c = classById(d.classId);
  const busy = state.busy.has(d.id);
  return `
    <article class="card" draggable="true" data-doc="${d.id}" style="--tab:${c ? c.color : '#b9b1a1'}">
      <div class="card-top">
        <span class="kind kind-${d.kind}">${ICONS[d.kind] || 'FILE'}</span>
        ${d.summary ? `<span class="badge ${d.summary.source === 'claude' ? 'badge-ai' : ''}">${d.summary.source === 'claude' ? 'AI summary' : 'Quick summary'}</span>` : ''}
        ${busy ? '<span class="spinner" title="Working…"></span>' : ''}
      </div>
      <h3 class="card-title" title="${esc(d.name)}">${esc(d.name)}</h3>
      <p class="card-snippet">${esc((d.summary?.overview || d.text || (d.kind === 'image' ? 'Image file' : 'No readable text')).slice(0, 140))}</p>
      <div class="card-meta">
        ${c ? `<span class="chip" style="--c:${c.color}">${esc(c.name)}</span>` : '<span class="chip muted">Unsorted</span>'}
        <span>${fmtSize(d.size)} · ${fmtDate(d.addedAt)}</span>
      </div>
    </article>`;
}

function renderFiles(r) {
  const q = state.search.toLowerCase();
  const docs = scopeDocs(r.id).filter(
    (d) => !q || d.name.toLowerCase().includes(q) || (d.text || '').toLowerCase().includes(q),
  );
  if (!scopeDocs(r.id).length) {
    return `
      <label class="empty-drop" for="file-input">
        <div class="empty-icon">⤓</div>
        <h2>Drag your assignments here</h2>
        <p>PDFs, Word docs, text files and images. They're stored privately in this browser.</p>
        <span class="btn">Or choose files</span>
      </label>
      <p class="muted small" style="text-align:center"><button class="link-btn" data-action="guide">New here? See how StashIt works</button></p>`;
  }
  return `
    <div class="toolbar">
      <input class="search" id="search" type="search" placeholder="Search files and their text…" value="${esc(state.search)}" />
      <span class="muted small">${docs.length} file${docs.length === 1 ? '' : 's'} · drag a card onto a class to move it</span>
    </div>
    <div class="grid">${docs.map(docCard).join('') || '<p class="muted">No files match your search.</p>'}</div>`;
}

function bestScore(t) {
  if (!t.attempts?.length) return null;
  return Math.max(...t.attempts.map((a) => Math.round((a.score / a.total) * 100)));
}

function renderTests(r) {
  const tests = scopeTests(r.id);
  const docs = scopeDocs(r.id);
  return `
    <div class="toolbar">
      <button class="btn" data-action="new-test" ${docs.length ? '' : 'disabled'}>＋ New practice test</button>
      <span class="muted small">${docs.length ? `Built from the ${docs.length} file(s) in ${esc(scopeName(r.id))}` : 'Add files first to build a test.'}</span>
    </div>
    ${
      tests.length
        ? `<div class="test-list">${tests
            .map((t) => {
              const best = bestScore(t);
              const c = classById(t.classId);
              return `
            <div class="test-row">
              <div>
                <h3><a href="#/t/${t.id}">${esc(t.title)}</a></h3>
                <p class="muted small">${t.questions.length} questions · ${t.source === 'claude' ? 'Written by Claude' : 'Offline fill-in-the-blank'} · ${fmtDate(t.createdAt)}${c && r.id === 'all' ? ` · ${esc(c.name)}` : ''}</p>
              </div>
              <div class="test-score">${best === null ? '<span class="muted small">Not taken</span>' : `<span class="score-pill ${best >= 80 ? 'good' : best >= 60 ? 'ok' : 'low'}">Best ${best}%</span><span class="muted small">${t.attempts.length} attempt${t.attempts.length > 1 ? 's' : ''}</span>`}</div>
              <div class="row-actions">
                <a class="btn small" href="#/t/${t.id}">${t.attempts?.length ? 'Retake' : 'Start'}</a>
                <button class="icon-btn" data-action="delete-test" data-id="${t.id}" title="Delete test">✕</button>
              </div>
            </div>`;
            })
            .join('')}</div>`
        : `<div class="empty-small"><h3>No practice tests yet</h3><p class="muted">Generate one from your stashed assignments to start reviewing.</p></div>`
    }`;
}

function summaryHTML(s) {
  if (!s) return '';
  return `
    <p class="overview">${esc(s.overview)}</p>
    ${s.key_points?.length ? `<h4>Key points</h4><ul>${s.key_points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${
      s.key_terms?.length
        ? `<h4>Key terms</h4><dl class="terms">${s.key_terms
            .map((t) => (t.definition ? `<div><dt>${esc(t.term)}</dt><dd>${esc(t.definition)}</dd></div>` : `<div><dt>${esc(t.term)}</dt></div>`))
            .join('')}</dl>`
        : ''
    }
    ${s.likely_test_topics?.length ? `<h4>Likely on the test</h4><ul class="topics">${s.likely_test_topics.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}`;
}

function renderReview(r) {
  const docs = scopeDocs(r.id);
  if (!docs.length) return `<div class="empty-small"><h3>Nothing to review yet</h3><p class="muted">Add files to this class first.</p></div>`;
  const missing = docs.filter((d) => !d.summary || d.summary.source !== 'claude').length;
  return `
    <div class="toolbar">
      <button class="btn" data-action="print">Print review sheet</button>
      ${hasAI() && missing ? `<button class="btn ghost" data-action="summarize-all" data-scope="${r.id}">Write AI summaries for ${missing} file${missing > 1 ? 's' : ''}</button>` : ''}
      <span class="muted small">All summaries in ${esc(scopeName(r.id))} on one page.</span>
    </div>
    <div class="review-sheet">
      <h2 class="print-only">${esc(scopeName(r.id))} — Review sheet</h2>
      ${docs
        .map(
          (d) => `
        <section class="review-item">
          <h3><button class="link-btn" data-open="${d.id}">${esc(d.name)}</button>
            ${state.busy.has(d.id) ? '<span class="spinner"></span>' : ''}</h3>
          ${d.summary ? summaryHTML(d.summary) : '<p class="muted">No summary yet.</p>'}
          ${d.notes ? `<h4>My notes</h4><p class="notes-print">${esc(d.notes)}</p>` : ''}
        </section>`,
        )
        .join('')}
    </div>`;
}

function renderClassView(r) {
  const c = classById(r.id);
  if (r.id !== 'all' && r.id !== 'unsorted' && !c) {
    return `<div class="empty-small"><h3>Class not found</h3><a href="#/">Back to all files</a></div>`;
  }
  const tab = (key, label) => `<a class="tab ${r.tab === key ? 'active' : ''}" href="${classHash(r.id, key)}">${label}</a>`;
  return `
    <header class="main-head">
      <div>
        <p class="eyebrow">${c ? 'Class' : 'Library'}</p>
        <h1 style="${c ? `--c:${c.color}` : ''}" class="${c ? 'class-title' : ''}">${esc(scopeName(r.id))}</h1>
      </div>
      <div class="head-actions">
        <label class="btn" for="file-input">⤒ Upload</label>
        ${c ? `<button class="btn ghost" data-action="rename-class">Rename</button><button class="btn ghost danger" data-action="delete-class">Delete</button>` : ''}
      </div>
    </header>
    <div class="tabs">
      ${tab('files', `Files <span class="count">${scopeDocs(r.id).length}</span>`)}
      ${tab('tests', `Practice tests <span class="count">${scopeTests(r.id).length}</span>`)}
      ${tab('review', 'Review sheet')}
    </div>
    <section class="tab-body">
      ${r.tab === 'tests' ? renderTests(r) : r.tab === 'review' ? renderReview(r) : renderFiles(r)}
    </section>`;
}

// ------------------------------------------- test taking
function renderTestView(r) {
  const t = testById(r.id);
  if (!t) return `<div class="empty-small"><h3>Test not found</h3><a href="#/">Back</a></div>`;
  if (!state.attempt || state.attempt.testId !== t.id) {
    state.attempt = { testId: t.id, answers: {}, self: {}, submitted: false };
  }
  const a = state.attempt;
  const back = classHash(t.classId || 'unsorted', 'tests');
  let scoreBox = '';
  if (a.submitted) {
    const { score, total, pending } = gradeAttempt(t, a);
    const pct = Math.round((score / total) * 100);
    scoreBox = `
      <div class="score-card ${pct >= 80 ? 'good' : pct >= 60 ? 'ok' : 'low'}">
        <div class="big">${pct}%</div>
        <div>
          <strong>${score} / ${total} correct</strong>
          <p class="small">${pending ? `Mark your ${pending} short answer${pending > 1 ? 's' : ''} below to finish grading.` : pct >= 80 ? 'Great work — you know this material.' : 'Review the explanations below, then try again.'}</p>
        </div>
        <div class="row-actions">
          <button class="btn" data-action="retake">Retake</button>
          ${a.saved ? '' : `<button class="btn ghost" data-action="save-attempt" ${pending ? 'disabled' : ''}>Save score</button>`}
        </div>
      </div>`;
  }
  return `
    <header class="main-head">
      <div>
        <p class="eyebrow"><a href="${back}">← ${esc(scopeName(t.classId || 'unsorted'))}</a></p>
        <h1>${esc(t.title)}</h1>
        <p class="muted small">${t.questions.length} questions${t.attempts?.length ? ` · best ${bestScore(t)}% over ${t.attempts.length} attempt(s)` : ''}</p>
      </div>
    </header>
    ${scoreBox}
    <ol class="questions">
      ${t.questions.map((q, i) => questionHTML(q, i, a)).join('')}
    </ol>
    ${a.submitted ? '' : `<div class="submit-bar"><span class="muted small">${Object.keys(a.answers).length} of ${t.questions.length} answered</span><button class="btn" data-action="submit-test">Check answers</button></div>`}`;
}

function norm(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isCorrect(q, ans, selfMark) {
  if (q.type === 'short') {
    if (selfMark !== undefined) return selfMark;
    return norm(ans) && norm(ans) === norm(q.answer) ? true : undefined; // undefined = needs self-marking
  }
  return norm(ans) === norm(q.answer);
}

function gradeAttempt(t, a) {
  let score = 0;
  let pending = 0;
  t.questions.forEach((q, i) => {
    const r = isCorrect(q, a.answers[i], a.self[i]);
    if (r === true) score++;
    if (r === undefined) pending++;
  });
  return { score, total: t.questions.length, pending };
}

function questionHTML(q, i, a) {
  const ans = a.answers[i];
  const done = a.submitted;
  const result = done ? isCorrect(q, ans, a.self[i]) : null;
  const src = q.sourceDocId && docById(q.sourceDocId);
  let body;
  if (q.type === 'short') {
    body = `<textarea class="short-input" data-q="${i}" rows="2" placeholder="Type your answer…" ${done ? 'disabled' : ''}>${esc(ans || '')}</textarea>`;
  } else {
    body = `<div class="choices">${q.choices
      .map((c) => {
        const chosen = norm(ans) === norm(c) && ans !== undefined;
        const correct = done && norm(c) === norm(q.answer);
        return `<label class="choice ${chosen ? 'chosen' : ''} ${correct ? 'correct' : ''} ${done && chosen && !correct ? 'wrong' : ''}">
          <input type="radio" name="q${i}" value="${esc(c)}" data-q="${i}" ${chosen ? 'checked' : ''} ${done ? 'disabled' : ''} />
          <span>${esc(c)}</span></label>`;
      })
      .join('')}</div>`;
  }
  let feedback = '';
  if (done) {
    const selfMark =
      q.type === 'short' && result === undefined
        ? `<div class="self-mark">Did you get it? <button class="btn small" data-action="self" data-q="${i}" data-v="1">✓ Yes</button><button class="btn small ghost" data-action="self" data-q="${i}" data-v="0">✗ No</button></div>`
        : '';
    feedback = `
      <div class="feedback ${result === true ? 'good' : result === false ? 'bad' : ''}">
        ${q.type === 'short' ? `<p><strong>Model answer:</strong> ${esc(q.answer)}</p>` : result === false ? `<p><strong>Answer:</strong> ${esc(q.answer)}</p>` : ''}
        ${q.explanation ? `<p>${esc(q.explanation)}</p>` : ''}
        ${src ? `<p class="small muted">Source: <button class="link-btn" data-open="${src.id}">${esc(src.name)}</button></p>` : ''}
        ${selfMark}
      </div>`;
  }
  const label = { mcq: 'Multiple choice', tf: 'True / False', short: 'Short answer' }[q.type];
  return `<li class="question ${done ? (result === true ? 'is-good' : result === false ? 'is-bad' : 'is-pending') : ''}">
    <p class="q-type">${label}</p>
    <p class="q-prompt">${esc(q.prompt)}</p>
    ${body}
    ${feedback}
  </li>`;
}

// ------------------------------------------- doc modal
function renderDocModal() {
  const d = docById(state.openDocId);
  if (!d) return '';
  const busy = state.busy.has(d.id);
  const tab = (key, label) => `<button class="tab ${state.docTab === key ? 'active' : ''}" data-doctab="${key}">${label}</button>`;
  let body = '';
  if (state.docTab === 'summary') {
    body = `
      <div class="summary-actions">
        <button class="btn" data-action="ai-summary" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner light"></span> Summarizing…' : d.summary?.source === 'claude' ? '↻ Re-summarize with Claude' : '✦ Summarize with Claude'}</button>
        <button class="btn ghost" data-action="quick-summary" ${d.text ? '' : 'disabled'}>Quick summary (offline)</button>
        ${d.summary ? `<span class="muted small">${d.summary.source === 'claude' ? 'Written by Claude' : 'Extracted offline'} · ${fmtDate(d.summary.at)}</span>` : ''}
      </div>
      ${d.summary ? `<div class="summary">${summaryHTML(d.summary)}</div>` : `<p class="muted">${d.text ? 'No summary yet.' : d.kind === 'pdf' || d.kind === 'image' ? 'No text layer was found (it may be a scan). Claude can still read it — try “Summarize with Claude”.' : 'No readable text in this file.'}</p>`}`;
  } else if (state.docTab === 'preview') {
    const url = getBlobUrl(d);
    if (d.kind === 'pdf' && url) body = `<iframe class="preview" src="${url}" title="${esc(d.name)}"></iframe>`;
    else if (d.kind === 'image' && url) body = `<img class="preview-img" src="${url}" alt="${esc(d.name)}" />`;
    else body = d.text ? `<pre class="text-view">${esc(d.text)}</pre>` : '<p class="muted">No preview available.</p>';
    if (url) body += `<p><a class="btn ghost small" href="${url}" download="${esc(d.name)}">Download original</a></p>`;
  } else if (state.docTab === 'text') {
    body = d.text ? `<pre class="text-view">${esc(d.text)}</pre>` : `<p class="muted">No text was extracted.${d.extractError ? ` (${esc(d.extractError)})` : ''}</p>`;
  } else {
    body = `<textarea class="notes" id="doc-notes" placeholder="Your own notes: what the teacher emphasized, mistakes you made, things to remember…">${esc(d.notes || '')}</textarea>
      <p class="muted small">Notes save automatically and appear on the review sheet.</p>`;
  }
  return `
  <div class="modal-backdrop" data-action="close-modal">
    <div class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(d.name)}">
      <header class="modal-head">
        <div class="modal-title"><span class="kind kind-${d.kind}">${ICONS[d.kind]}</span><h2 title="${esc(d.name)}">${esc(d.name)}</h2></div>
        <div class="head-actions">
          <select id="doc-class" title="Move to class">
            <option value="">Unsorted</option>
            ${state.classes.map((c) => `<option value="${c.id}" ${c.id === d.classId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
          <button class="btn ghost danger small" data-action="delete-doc">Delete</button>
          <button class="icon-btn" data-action="close-modal" aria-label="Close">✕</button>
        </div>
      </header>
      <div class="tabs">${tab('summary', 'Summary')}${tab('preview', 'Preview')}${tab('text', 'Text')}${tab('notes', 'My notes')}</div>
      <div class="modal-body">${body}</div>
    </div>
  </div>`;
}

const blobUrls = new Map();
function getBlobUrl(d) {
  if (!d.blob) return null;
  if (!blobUrls.has(d.id)) blobUrls.set(d.id, URL.createObjectURL(d.blob));
  return blobUrls.get(d.id);
}

// ------------------------------------------- generic modal (settings, test builder, prompts)
function openModal(html, onMount) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop" data-action="close-generic"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  onMount?.(root.querySelector('.modal'));
}
function closeModal() {
  $('#modal-root').innerHTML = '';
}

function openGuide() {
  openModal(`
    <header class="modal-head"><h2>Getting started</h2><button class="icon-btn" data-action="close-generic">✕</button></header>
    <div class="modal-body">
      <p class="muted small">StashIt keeps your graded assignments in one place so you can review them before tests. Everything stays in your browser.</p>
      <ol class="steps">
        <li><strong>Create a class.</strong> Type a name like <em>BIO 101</em> in “+ New class” in the sidebar.</li>
        <li><strong>Add your files.</strong> Drag PDFs, Word docs, text files or images onto the page or onto a class in the sidebar, or click “Or choose files”. Drag a file card onto another class to move it.</li>
        <li><strong>Read the summary.</strong> Click a file to see its summary, key terms and your own notes.</li>
        <li><strong>Practice.</strong> Open a class’s Tests tab, click “New practice test”, and pick the files, number of questions, difficulty and question types. Your scores are saved.</li>
        <li><strong>Review.</strong> The Review tab puts all summaries and notes for a class on one printable page.</li>
        <li><strong>Optional: turn on Claude.</strong> Add your own Anthropic API key in Settings for richer summaries and tests. Without a key, StashIt works offline.</li>
      </ol>
      <p class="muted small">Tip: use Settings → Export backup to move your stash to another computer.</p>
      <div class="row-actions"><button class="btn" data-action="close-generic">Got it</button></div>
    </div>`);
  setSetting('seenGuide', true);
}

function openSettings(note = '') {
  openModal(
    `
    <header class="modal-head"><h2>Settings</h2><button class="icon-btn" data-action="close-generic">✕</button></header>
    <div class="modal-body">
      ${note ? `<p class="note">${esc(note)}</p>` : ''}
      <h3>Claude (optional)</h3>
      <p class="muted small">StashIt works offline with quick summaries and fill-in-the-blank tests. Add your own Anthropic API key to get
      real summaries and full practice tests written by Claude. The key is stored only in this browser and is sent only to Anthropic's API.
      Get a key at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com</a>.</p>
      <form id="settings-form" class="form">
        <label>API key<input type="password" name="apiKey" value="${esc(state.settings.apiKey)}" placeholder="sk-ant-…" autocomplete="off" /></label>
        <label>Model<select name="model">${MODELS.map((m) => `<option value="${m.id}" ${m.id === state.settings.model ? 'selected' : ''}>${m.label}</option>`).join('')}</select></label>
        <div class="row-actions"><button class="btn" type="submit">Save</button>${state.settings.apiKey ? '<button class="btn ghost" type="button" data-action="clear-key">Remove key</button>' : ''}</div>
      </form>
      <hr />
      <h3>Backup</h3>
      <p class="muted small">Your stash lives in this browser only. Export a backup to move it to another computer or keep it safe.</p>
      <div class="row-actions">
        <button class="btn ghost" data-action="export">Export backup</button>
        <label class="btn ghost" for="import-input">Import backup</label>
        <button class="btn ghost danger" data-action="wipe">Delete everything</button>
      </div>
    </div>`,
  );
}

function openTestBuilder(scopeId) {
  const docs = scopeDocs(scopeId);
  const usable = (d) => (d.text && d.text.length > 80) || d.kind === 'pdf' || d.kind === 'image';
  openModal(
    `
    <header class="modal-head"><h2>New practice test</h2><button class="icon-btn" data-action="close-generic">✕</button></header>
    <form class="modal-body form" id="builder-form">
      <fieldset>
        <legend>Use these files</legend>
        <div class="doc-picks">
          ${docs
            .map(
              (d) => `<label class="pick"><input type="checkbox" name="doc" value="${d.id}" ${usable(d) ? 'checked' : ''} />
              <span class="kind kind-${d.kind}">${ICONS[d.kind]}</span><span class="pick-name">${esc(d.name)}</span></label>`,
            )
            .join('')}
        </div>
      </fieldset>
      <div class="form-row">
        <label>Questions<select name="count">${[5, 10, 15, 20, 30].map((n) => `<option ${n === 10 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>Difficulty<select name="difficulty"><option value="easy">Easy</option><option value="medium" selected>Medium</option><option value="hard">Hard (exam-level)</option></select></label>
      </div>
      <fieldset>
        <legend>Question types</legend>
        <div class="inline-checks">
          <label><input type="checkbox" name="type" value="mcq" checked /> Multiple choice</label>
          <label><input type="checkbox" name="type" value="tf" checked /> True / False</label>
          <label><input type="checkbox" name="type" value="short" checked /> Short answer</label>
        </div>
      </fieldset>
      <fieldset>
        <legend>Written by</legend>
        <div class="inline-checks">
          <label><input type="radio" name="mode" value="claude" ${hasAI() ? 'checked' : ''} /> Claude ${hasAI() ? '' : '<span class="muted small">(add an API key in Settings)</span>'}</label>
          <label><input type="radio" name="mode" value="offline" ${hasAI() ? '' : 'checked'} /> Offline (fill-in-the-blank from your text)</label>
        </div>
      </fieldset>
      <div class="row-actions"><button class="btn" type="submit" id="builder-submit">Generate test</button></div>
    </form>`,
    (m) => {
      $('#builder-form', m).addEventListener('submit', (e) => {
        e.preventDefault();
        buildTest(scopeId, new FormData(e.target));
      });
    },
  );
}

async function buildTest(scopeId, form) {
  const docs = form.getAll('doc').map(docById).filter(Boolean);
  const count = Number(form.get('count'));
  const types = form.getAll('type');
  const mode = form.get('mode');
  if (!docs.length) return toast('Pick at least one file.', 'error');
  if (!types.length) return toast('Pick at least one question type.', 'error');
  const classId = scopeId === 'all' || scopeId === 'unsorted' ? (new Set(docs.map((d) => d.classId)).size === 1 ? docs[0].classId : null) : scopeId;
  let questions;
  let title;
  const btn = $('#builder-submit');
  if (mode === 'claude') {
    if (!hasAI()) return openSettings('Add your Claude API key to have Claude write tests.');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner light"></span> Claude is writing your test…';
    try {
      const { aiQuiz } = await loadAI();
      const out = await aiQuiz({
        apiKey: state.settings.apiKey,
        model: state.settings.model,
        docs,
        count,
        types,
        difficulty: form.get('difficulty'),
      });
      questions = out.questions;
      title = out.title;
    } catch (err) {
      toast(err.message, 'error', 6000);
      btn.disabled = false;
      btn.textContent = 'Generate test';
      return;
    }
  } else {
    questions = localQuiz(docs, count);
    if (!questions.length) return toast('Not enough text in those files to build an offline test.', 'error', 5000);
    title = `${scopeName(classId || 'unsorted')} review — ${new Date().toLocaleDateString()}`;
  }
  const test = { id: uid(), classId, title, source: mode, docIds: docs.map((d) => d.id), questions, createdAt: Date.now(), attempts: [] };
  await saveTest(test);
  closeModal();
  state.attempt = null;
  location.hash = `#/t/${test.id}`;
}

// ------------------------------------------- main render
function render() {
  const r = route();
  $('#sidebar').innerHTML = renderSidebar(r);
  $('#main').innerHTML = r.view === 'test' ? renderTestView(r) : renderClassView(r);
  $('#doc-modal-root').innerHTML = state.openDocId ? renderDocModal() : '';
}

// Re-render while keeping search focus/caret.
function renderKeepingSearch() {
  const el = $('#search');
  const pos = el?.selectionStart;
  render();
  const n = $('#search');
  if (n && pos != null) {
    n.focus();
    n.setSelectionRange(pos, pos);
  }
}

// ---------------------------------------------------------------- events
function currentScope() {
  const r = route();
  return r.view === 'class' ? r.id : testById(r.id)?.classId || 'unsorted';
}

document.addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open]');
  if (open) {
    state.openDocId = open.dataset.open;
    state.docTab = 'summary';
    return render();
  }
  const card = e.target.closest('[data-doc]');
  if (card && !e.target.closest('button,a,select')) {
    state.openDocId = card.dataset.doc;
    state.docTab = 'summary';
    return render();
  }
  const dt = e.target.closest('[data-doctab]');
  if (dt) {
    state.docTab = dt.dataset.doctab;
    return render();
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  // Backdrop clicks close only when clicking the backdrop itself.
  if ((action === 'close-modal' || action === 'close-generic') && el.classList.contains('modal-backdrop') && e.target !== el) return;
  const r = route();
  switch (action) {
    case 'close-modal':
      state.openDocId = null;
      return render();
    case 'close-generic':
      return closeModal();
    case 'guide':
      return openGuide();
    case 'settings':
      return openSettings();
    case 'clear-key':
      state.settings.apiKey = '';
      await setSetting('apiKey', '');
      closeModal();
      toast('API key removed');
      return render();
    case 'export': {
      const blob = await exportAll();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `stashit-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      return;
    }
    case 'wipe':
      if (!confirm('Delete ALL classes, files and tests from this browser? Export a backup first if unsure.')) return;
      await Promise.all(['classes', 'docs', 'tests'].map((s) => db.clear(s)));
      await load();
      closeModal();
      location.hash = '#/';
      return render();
    case 'rename-class': {
      const c = classById(r.id);
      const name = prompt('Rename class', c.name);
      if (name && name.trim()) {
        c.name = name.trim();
        await db.put('classes', c);
        render();
      }
      return;
    }
    case 'delete-class':
      return deleteClass(r.id);
    case 'delete-doc':
      if (await deleteDoc(state.openDocId)) {
        state.openDocId = null;
        render();
      }
      return;
    case 'ai-summary':
      return summarize(state.openDocId, 'claude');
    case 'quick-summary':
      return summarize(state.openDocId, 'quick');
    case 'summarize-all': {
      const docs = scopeDocs(el.dataset.scope).filter((d) => !d.summary || d.summary.source !== 'claude');
      for (const d of docs) await summarize(d.id, 'claude');
      return;
    }
    case 'print':
      return window.print();
    case 'new-test':
      return openTestBuilder(r.id);
    case 'delete-test': {
      const t = testById(el.dataset.id);
      if (t && confirm(`Delete the test “${t.title}”?`)) {
        await db.del('tests', t.id);
        state.tests = state.tests.filter((x) => x.id !== t.id);
        render();
      }
      return;
    }
    case 'submit-test': {
      const t = testById(r.id);
      const unanswered = t.questions.length - Object.keys(state.attempt.answers).length;
      if (unanswered && !confirm(`You left ${unanswered} question(s) blank. Check answers anyway?`)) return;
      state.attempt.submitted = true;
      render();
      return window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    case 'self':
      state.attempt.self[el.dataset.q] = el.dataset.v === '1';
      return render();
    case 'save-attempt': {
      const t = testById(r.id);
      const { score, total } = gradeAttempt(t, state.attempt);
      t.attempts = [...(t.attempts || []), { at: Date.now(), score, total }];
      await saveTest(t);
      state.attempt.saved = true;
      toast(`Saved: ${score}/${total}`, 'ok');
      return render();
    }
    case 'retake':
      state.attempt = null;
      render();
      return window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});

document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'file-input') {
    await addFiles(t.files, currentScope());
    t.value = '';
  } else if (t.id === 'import-input') {
    try {
      await importAll(t.files[0]);
      await load();
      closeModal();
      toast('Backup imported', 'ok');
      render();
    } catch (err) {
      toast(err.message, 'error', 6000);
    }
    t.value = '';
  } else if (t.id === 'doc-class') {
    await moveDoc(state.openDocId, t.value || null);
  } else if (t.matches('input[type=radio][data-q]')) {
    state.attempt.answers[t.dataset.q] = t.value;
    render();
  }
});

let notesTimer;
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'search') {
    state.search = t.value;
    renderKeepingSearch();
  } else if (t.id === 'doc-notes') {
    const doc = docById(state.openDocId);
    doc.notes = t.value;
    clearTimeout(notesTimer);
    notesTimer = setTimeout(() => db.put('docs', doc), 400);
  } else if (t.matches('textarea[data-q]')) {
    if (t.value.trim()) state.attempt.answers[t.dataset.q] = t.value;
    else delete state.attempt.answers[t.dataset.q];
    const bar = $('.submit-bar .muted');
    const test = testById(route().id);
    if (bar && test) bar.textContent = `${Object.keys(state.attempt.answers).length} of ${test.questions.length} answered`;
  }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'new-class-form') {
    e.preventDefault();
    const c = await createClass(new FormData(e.target).get('name'));
    if (c) location.hash = classHash(c.id);
    render();
  } else if (e.target.id === 'settings-form') {
    e.preventDefault();
    const f = new FormData(e.target);
    state.settings.apiKey = String(f.get('apiKey') || '').trim();
    state.settings.model = String(f.get('model'));
    await setSetting('apiKey', state.settings.apiKey);
    await setSetting('model', state.settings.model);
    closeModal();
    toast(state.settings.apiKey ? 'Claude is ready' : 'Settings saved', 'ok');
    render();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('#modal-root').innerHTML) closeModal();
  else if (state.openDocId) {
    state.openDocId = null;
    render();
  }
});

// ---------------------------------------------------------------- drag & drop
const DOC_MIME = 'application/x-stashit-doc';
let dragDepth = 0;
const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const isDocDrag = (e) => [...(e.dataTransfer?.types || [])].includes(DOC_MIME);

document.addEventListener('dragstart', (e) => {
  const card = e.target.closest?.('[data-doc]');
  if (!card) return;
  e.dataTransfer.setData(DOC_MIME, card.dataset.doc);
  e.dataTransfer.effectAllowed = 'move';
  card.classList.add('dragging');
  document.body.classList.add('doc-dragging');
});
document.addEventListener('dragend', (e) => {
  e.target.closest?.('[data-doc]')?.classList.remove('dragging');
  document.body.classList.remove('doc-dragging');
  document.querySelectorAll('.drop-hover').forEach((x) => x.classList.remove('drop-hover'));
});

document.addEventListener('dragenter', (e) => {
  if (isFileDrag(e)) {
    dragDepth++;
    document.body.classList.add('file-dragging');
    $('#drop-target-name').textContent = scopeName(currentScope() === 'all' ? 'unsorted' : currentScope());
  }
});
document.addEventListener('dragleave', (e) => {
  if (isFileDrag(e) && --dragDepth <= 0) {
    dragDepth = 0;
    document.body.classList.remove('file-dragging');
  }
});
document.addEventListener('dragover', (e) => {
  if (!isFileDrag(e) && !isDocDrag(e)) return;
  e.preventDefault();
  document.querySelectorAll('.drop-hover').forEach((x) => x.classList.remove('drop-hover'));
  const target = e.target.closest?.('[data-drop]');
  if (target) {
    target.classList.add('drop-hover');
    if (isFileDrag(e)) $('#drop-target-name').textContent = scopeName(target.dataset.drop === 'all' ? 'unsorted' : target.dataset.drop);
  } else if (isFileDrag(e)) {
    $('#drop-target-name').textContent = scopeName(currentScope() === 'all' ? 'unsorted' : currentScope());
  }
  e.dataTransfer.dropEffect = isDocDrag(e) ? (target ? 'move' : 'none') : 'copy';
});
document.addEventListener('drop', async (e) => {
  if (!isFileDrag(e) && !isDocDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('file-dragging', 'doc-dragging');
  document.querySelectorAll('.drop-hover').forEach((x) => x.classList.remove('drop-hover'));
  const target = e.target.closest?.('[data-drop]')?.dataset.drop;
  if (isDocDrag(e)) {
    if (!target || target === 'all') return;
    return moveDoc(e.dataTransfer.getData(DOC_MIME), target === 'unsorted' ? null : target);
  }
  const dest = target ?? currentScope();
  await addFiles(e.dataTransfer.files, dest === 'all' || dest === 'unsorted' ? null : dest);
});

window.addEventListener('hashchange', () => {
  state.search = '';
  if (route().view !== 'test') state.attempt = null;
  render();
  window.scrollTo(0, 0);
});

// ---------------------------------------------------------------- boot
load().then(async () => {
  render();
  if (!state.docs.length && !(await getSetting('seenGuide', false))) openGuide();
}).catch((err) => {
  console.error(err);
  $('#main').innerHTML = `<div class="empty-small"><h3>Couldn't open storage</h3><p class="muted">${esc(err.message)}</p></div>`;
});

// Expose for tests/debugging.
window.__stashit = { state, kindOf };
