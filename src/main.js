import './style.css';
import { db, uid, getSetting, setSetting, exportAll, importAll } from './db.js';
import { extractText, pdfThumbnail } from './extract.js';
import { localSummary, localQuiz, localOnePager } from './local.js';
import { MODELS, DEFAULT_MODEL } from './models.js';
import { icon } from './icons.js';
import { flipRender, modalIn, markTest, sweepHighlights } from './motion.js';

// The Claude SDK is only downloaded when an AI feature is first used.
const loadAI = () => import('./ai.js');

// Textbook-cover colors for classes: deep, muted, distinct from each other.
const COLORS = ['#2F6B4F', '#8C2F39', '#B7832F', '#2C6E8F', '#5B4B8A', '#3E7C7B', '#A0522D', '#4A5D23'];

const state = {
  classes: [],
  docs: [],
  tests: [],
  onepagers: [],
  settings: { apiKey: '', model: DEFAULT_MODEL },
  search: '',
  docTab: 'summary',
  sweep: false, // play the highlighter on the next summary render
  busy: new Set(),
  attempt: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const plural = (n, w, pl = `${w}s`) => `${n} ${n === 1 ? w : pl}`;
const stripExt = (n) => n.replace(/\.[a-z0-9]{2,5}$/i, '');
const classById = (id) => state.classes.find((c) => c.id === id);
const docById = (id) => state.docs.find((d) => d.id === id);
const testById = (id) => state.tests.find((t) => t.id === id);
const pagerById = (id) => state.onepagers.find((p) => p.id === id);
const hasAI = () => !!state.settings.apiKey;
const KIND_LABEL = { pdf: 'PDF', docx: 'Word document', text: 'Text file', image: 'Image', other: 'File' };

// ---------------------------------------------------------------- routing
function route() {
  const p = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (p[0] === 'd' && p[1]) return { view: 'doc', id: p[1] };
  if (p[0] === 't' && p[1]) return { view: 'test', id: p[1] };
  if (p[0] === 'p' && p[1]) return { view: 'onepager', id: p[1] };
  if (p[0] === 'c' && p[1]) return { view: 'class', id: p[1], tab: p[2] || 'files' };
  if (p[0] === 'unsorted') return { view: 'class', id: 'unsorted', tab: p[1] || 'files' };
  return { view: 'class', id: 'all', tab: ['review', 'onepagers', 'tests'].includes(p[0]) ? p[0] : 'files' };
}
function classHash(id, tab = 'files') {
  const t = tab === 'files' ? '' : `/${tab}`;
  if (!id || id === 'unsorted') return `#/unsorted${t}`;
  if (id === 'all') return `#/${tab === 'files' ? '' : tab}`;
  return `#/c/${id}${t}`;
}
const inScope = (id) => (item) =>
  id === 'all' ? true : id === 'unsorted' ? !item.classId || !classById(item.classId) : item.classId === id;
const scopeDocs = (id) => state.docs.filter(inScope(id));
const scopeTests = (id) => state.tests.filter(inScope(id));
const scopePagers = (id) => state.onepagers.filter(inScope(id));
function scopeName(id) {
  if (id === 'all') return 'All files';
  if (!id || id === 'unsorted') return 'Unsorted';
  return classById(id)?.name ?? 'Unsorted';
}
function currentScope() {
  const r = route();
  if (r.view === 'class') return r.id;
  const item = r.view === 'doc' ? docById(r.id) : r.view === 'test' ? testById(r.id) : pagerById(r.id);
  return item?.classId || 'unsorted';
}

// ---------------------------------------------------------------- toasts
function toast(msg, kind = 'info', ms = 3600) {
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = msg;
  const box = $('#toasts');
  box.appendChild(el);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}

// ---------------------------------------------------------------- data
async function load() {
  const [classes, docs, tests, onepagers] = await Promise.all(['classes', 'docs', 'tests', 'onepagers'].map((s) => db.all(s)));
  state.classes = classes.sort((a, b) => a.createdAt - b.createdAt);
  state.docs = docs.sort((a, b) => b.addedAt - a.addedAt);
  state.tests = tests.sort((a, b) => b.createdAt - a.createdAt);
  state.onepagers = onepagers.sort((a, b) => b.createdAt - a.createdAt);
  state.settings.apiKey = await getSetting('apiKey', '');
  state.settings.model = await getSetting('model', DEFAULT_MODEL);
}

async function put(store, list, item) {
  await db.put(store, item);
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list[i] = item;
  else list.unshift(item);
}
const saveDoc = (d) => put('docs', state.docs, d);
const saveTest = (t) => put('tests', state.tests, t);
const savePager = (p) => put('onepagers', state.onepagers, p);

// PDFs stashed before thumbnails existed get one in the background.
async function backfillThumbs() {
  for (const d of state.docs.filter((x) => x.kind === 'pdf' && !x.thumb && x.blob)) {
    try {
      d.thumb = await pdfThumbnail(d.blob);
      if (d.thumb) {
        await db.put('docs', d);
        render();
      }
    } catch {
      /* leave it without a thumbnail */
    }
  }
}

async function createClass(name) {
  name = name.trim();
  if (!name) return null;
  const c = { id: uid(), name, color: COLORS[state.classes.length % COLORS.length], createdAt: Date.now() };
  await db.put('classes', c);
  state.classes.push(c);
  return c;
}

async function addFiles(files, classId) {
  const list = [...files].filter((f) => f.size > 0);
  if (!list.length) return;
  const target = classId && classById(classId) ? classId : null;
  toast(`Adding ${plural(list.length, 'file')}…`);
  for (const file of list) {
    const { kind, text, pages, thumb, error } = await extractText(file);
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
      thumb: thumb || null,
      extractError: error || null,
      addedAt: Date.now(),
      notes: '',
      summary: text && text.length > 80 ? { ...localSummary(text), source: 'quick', at: Date.now() } : null,
    };
    await saveDoc(doc);
    flipRender(render);
  }
  toast(`Added ${plural(list.length, 'file')} to ${scopeName(target)}`, 'ok');
}

async function moveDoc(docId, classId) {
  const doc = docById(docId);
  if (!doc) return;
  doc.classId = classId && classById(classId) ? classId : null;
  await saveDoc(doc);
  toast(`Moved ${stripExt(doc.name)} to ${scopeName(doc.classId)}`, 'ok');
  flipRender(render, { enter: false });
}

async function deleteDoc(id) {
  const doc = docById(id);
  if (!doc || !confirm(`Delete ${doc.name}? This can't be undone.`)) return false;
  await db.del('docs', id);
  state.docs = state.docs.filter((d) => d.id !== id);
  toast(`Deleted ${stripExt(doc.name)}`);
  return true;
}

async function deleteClass(id) {
  const c = classById(id);
  if (!c) return;
  const n = scopeDocs(id).length;
  if (!confirm(`Delete the class ${c.name}?${n ? ` Its ${plural(n, 'file')} will move to Unsorted.` : ''}`)) return;
  for (const [store, list] of [['docs', state.docs], ['tests', state.tests], ['onepagers', state.onepagers]]) {
    for (const item of list.filter((x) => x.classId === id)) {
      item.classId = null;
      await db.put(store, item);
    }
  }
  await db.del('classes', id);
  state.classes = state.classes.filter((x) => x.id !== id);
  toast(`Deleted ${c.name}`);
  location.hash = '#/';
}

async function summarize(docId, mode) {
  const doc = docById(docId);
  if (!doc) return;
  if (mode === 'quick') {
    doc.summary = { ...localSummary(doc.text), source: 'quick', at: Date.now() };
    await saveDoc(doc);
    state.sweep = true;
    return render();
  }
  if (!hasAI()) return openSettings('Add your Claude API key to write full summaries.');
  state.busy.add(docId);
  render();
  try {
    const { aiSummary } = await loadAI();
    const s = await aiSummary({ apiKey: state.settings.apiKey, model: state.settings.model, doc });
    doc.summary = { ...s, source: 'claude', at: Date.now() };
    await saveDoc(doc);
    state.sweep = true;
    toast(`Summarized ${stripExt(doc.name)}`, 'ok');
  } catch (err) {
    toast(err.message, 'error', 7000);
  } finally {
    state.busy.delete(docId);
    render();
  }
}

// ---------------------------------------------------------------- shared bits
function swatch(c) {
  return `<span class="swatch" style="--c:${c ? c.color : 'var(--unsorted)'}"></span>`;
}

const blobUrls = new Map();
function blobUrl(d) {
  if (!d.blob) return null;
  if (!blobUrls.has(d.id)) blobUrls.set(d.id, URL.createObjectURL(d.blob));
  return blobUrls.get(d.id);
}

function thumbHTML(d) {
  if (d.thumb) return `<span class="thumb"><img src="${d.thumb}" alt="" loading="lazy" /></span>`;
  if (d.kind === 'image' && d.blob) return `<span class="thumb"><img src="${blobUrl(d)}" alt="" loading="lazy" /></span>`;
  if (d.text) return `<span class="thumb thumb-text" aria-hidden="true">${esc(d.text.slice(0, 420))}</span>`;
  return `<span class="thumb thumb-blank" aria-hidden="true">${icon('file', 16)}</span>`;
}

// Wrap the first mention of each key term in a highlighter mark.
function highlight(text, terms) {
  let out = esc(text);
  for (const t of terms) {
    if (!t || t.length < 3) continue;
    const term = esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^\\w>])(${term})(?![\\w<])`, 'i');
    out = out.replace(re, '$1<mark class="hl">$2</mark>');
  }
  return out;
}

function emptyNote(title, body, action = '') {
  return `<div class="empty-note"><h2>${title}</h2><p>${body}</p>${action}</div>`;
}

// ---------------------------------------------------------------- sidebar
function renderSidebar() {
  const scope = currentScope();
  const item = (id, label, count, c) => `
    <a class="shelf-item ${scope === id ? 'active' : ''}" href="${classHash(id)}" data-drop="${id}" style="--c:${c ? c.color : 'var(--desk-2)'}" ${scope === id ? 'aria-current="page"' : ''}>
      ${c === undefined ? '<span class="swatch swatch-all"></span>' : swatch(c)}
      <span class="shelf-label">${esc(label)}</span>
      <span class="shelf-count">${count}</span>
    </a>`;
  return `
    <a class="wordmark" href="#/">StashIt</a>
    <nav class="shelf" aria-label="Library">
      ${item('all', 'All files', state.docs.length)}
      ${item('unsorted', 'Unsorted', scopeDocs('unsorted').length, null)}
    </nav>
    <h2 class="shelf-heading">Classes</h2>
    <nav class="shelf" aria-label="Classes">
      ${state.classes.map((c) => item(c.id, c.name, scopeDocs(c.id).length, c)).join('') || '<p class="shelf-empty">Make a class for each course you take.</p>'}
    </nav>
    <form class="new-class" id="new-class-form">
      <label class="sr-only" for="new-class-name">New class name</label>
      <span class="new-class-icon">${icon('plus', 16)}</span>
      <input id="new-class-name" name="name" placeholder="New class" maxlength="60" autocomplete="off" />
    </form>
    <div class="desk-foot">
      <button class="desk-btn" data-action="guide">${icon('book', 16)} Getting started</button>
      <button class="desk-btn" data-action="settings">${icon('settings', 16)} Settings and backup</button>
      <p class="ai-state">${hasAI() ? 'Claude writes your summaries and tests.' : 'Offline mode. Add a Claude key in Settings for full summaries.'}</p>
    </div>`;
}

// ---------------------------------------------------------------- class page
function renderClassPage(r) {
  const c = classById(r.id);
  if (r.id !== 'all' && r.id !== 'unsorted' && !c) {
    return emptyNote('This class no longer exists', 'It may have been deleted.', '<a class="btn" href="#/">Go to all files</a>');
  }
  const docs = scopeDocs(r.id);
  const tests = scopeTests(r.id);
  const pagers = scopePagers(r.id);
  const tab = (key, label, n) =>
    `<a class="tab ${r.tab === key ? 'active' : ''}" href="${classHash(r.id, key)}" ${r.tab === key ? 'aria-current="page"' : ''}>${label}${n === undefined ? '' : `<span class="tab-n">${n}</span>`}</a>`;
  const body =
    r.tab === 'review'
      ? renderReview(r, docs)
      : r.tab === 'onepagers'
        ? renderPagerList(r, pagers, docs)
        : r.tab === 'tests'
          ? renderTestList(r, tests, docs)
          : renderFiles(r, docs);
  return `
    <header class="page-head">
      <div class="title-block">
        <h1 class="page-title">${esc(scopeName(r.id))}</h1>
        <p class="page-sub">${plural(docs.length, 'file')}, ${plural(pagers.length, 'one-pager')}, ${plural(tests.length, 'practice test')}</p>
      </div>
      <div class="head-actions">
        ${c ? `<button class="btn quiet" data-action="rename-class">Rename</button><button class="btn quiet danger" data-action="delete-class">Delete class</button>` : ''}
        <label class="btn primary" for="file-input">${icon('upload', 16)} Add files</label>
      </div>
    </header>
    <nav class="tabs" aria-label="${esc(scopeName(r.id))} sections">
      ${tab('files', 'Files', docs.length)}
      ${tab('review', 'Review sheet')}
      ${tab('onepagers', 'One-pagers', pagers.length)}
      ${tab('tests', 'Practice tests', tests.length)}
    </nav>
    <section class="tab-body">${body}</section>`;
}

function renderFiles(r, docs) {
  if (!docs.length) {
    return `
      <label class="drop-zone" for="file-input">
        <span class="drop-zone-art" aria-hidden="true">${icon('upload', 26)}</span>
        <span class="drop-zone-title">Drop your graded assignments here</span>
        <span class="drop-zone-body">PDFs, Word documents, text files and photos of your work. Everything stays in this browser.</span>
        <span class="btn primary">Choose files</span>
      </label>
      <p class="guide-prompt hint">New here? <button class="text-link" data-action="guide">See how StashIt works</button></p>`;
  }
  const q = state.search.toLowerCase();
  const shown = docs.filter((d) => !q || d.name.toLowerCase().includes(q) || (d.text || '').toLowerCase().includes(q));
  return `
    <div class="list-tools">
      <label class="search">${icon('search', 16)}<span class="sr-only">Search files</span>
        <input id="search" type="search" placeholder="Search names and contents" value="${esc(state.search)}" /></label>
      <p class="hint">Drag a file onto a class to move it.</p>
    </div>
    <ol class="contents">
      ${shown
        .map((d) => {
          const c = classById(d.classId);
          const busy = state.busy.has(d.id);
          const line = d.summary?.overview || d.text || (d.kind === 'image' ? 'Image' : 'No readable text');
          const status = busy
            ? '<span class="spinner" role="status" aria-label="Summarizing"></span>'
            : d.summary?.source === 'claude'
              ? 'Summarized by Claude'
              : d.summary
                ? 'Quick summary'
                : 'No summary';
          return `
        <li class="entry" data-flip-id="${d.id}" data-doc="${d.id}" draggable="true">
          <a class="entry-link" href="#/d/${d.id}">
            ${thumbHTML(d)}
            <span class="entry-main">
              <span class="entry-title">${esc(stripExt(d.name))}</span>
              <span class="entry-line">${esc(line.slice(0, 200))}</span>
            </span>
            <span class="entry-meta">
              ${r.id === 'all' ? `<span class="entry-class">${swatch(c)}${esc(scopeName(d.classId))}</span>` : ''}
              <span>${status}</span>
              <span class="entry-date">${fmtDate(d.addedAt)}</span>
            </span>
          </a>
        </li>`;
        })
        .join('')}
    </ol>
    ${shown.length ? '' : `<p class="hint pad-top">Nothing matches “${esc(state.search)}”.</p>`}`;
}

function summaryBlocks(s) {
  const terms = (s.key_terms || []).map((t) => t.term);
  return `
    <div class="spread">
      <div class="spread-main">
        <p class="lede">${highlight(s.overview || '', terms)}</p>
        ${s.key_points?.length ? `<h3 class="sub">Key points</h3><ul class="points">${s.key_points.map((p) => `<li>${highlight(p, terms)}</li>`).join('')}</ul>` : ''}
      </div>
      <aside class="spread-margin">
        ${s.key_terms?.length ? `<h3 class="margin-head">Key terms</h3><dl class="margin-terms">${s.key_terms.map((t) => `<div><dt>${esc(t.term)}</dt>${t.definition ? `<dd>${esc(t.definition)}</dd>` : ''}</div>`).join('')}</dl>` : ''}
        ${s.likely_test_topics?.length ? `<h3 class="margin-head red">Likely on the test</h3><ul class="margin-topics">${s.likely_test_topics.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
      </aside>
    </div>`;
}

function renderReview(r, docs) {
  if (!docs.length) return emptyNote('Nothing to review yet', 'Add files to this class and their summaries will collect here.');
  const needAI = docs.filter((d) => d.summary?.source !== 'claude').length;
  return `
    <div class="list-tools">
      <p class="hint">Every summary in ${esc(scopeName(r.id))}, in one place to read through.</p>
      <div class="head-actions">
        ${hasAI() && needAI ? `<button class="btn quiet" data-action="summarize-all" data-scope="${r.id}">${icon('sparkle', 16)} Summarize ${plural(needAI, 'file')} with Claude</button>` : ''}
        <button class="btn quiet" data-action="print">${icon('print', 16)} Print</button>
      </div>
    </div>
    <div class="review">
      <h1 class="print-only">${esc(scopeName(r.id))} review sheet</h1>
      ${docs
        .map(
          (d) => `
        <article class="review-entry">
          <h2 class="review-title"><a href="#/d/${d.id}">${esc(stripExt(d.name))}</a>${state.busy.has(d.id) ? ' <span class="spinner"></span>' : ''}</h2>
          ${d.summary ? summaryBlocks(d.summary) : '<p class="hint">No summary yet. Open the file to make one.</p>'}
          ${d.notes ? `<div class="spread"><div class="spread-main"><h3 class="sub">My notes</h3><p class="my-notes">${esc(d.notes)}</p></div></div>` : ''}
        </article>`,
        )
        .join('')}
    </div>`;
}

function renderPagerList(r, pagers, docs) {
  return `
    <div class="list-tools">
      <p class="hint">${docs.length ? 'A one-pager condenses several files into a single printable study sheet.' : 'Add files first, then condense them into a one-pager.'}</p>
      <button class="btn primary" data-action="new-onepager" ${docs.length ? '' : 'disabled'}>${icon('plus', 16)} New one-pager</button>
    </div>
    ${
      pagers.length
        ? `<ol class="rows">${pagers
            .map(
              (p) => `
          <li class="row">
            <a class="row-main" href="#/p/${p.id}">
              <span class="row-title">${esc(p.title)}</span>
              <span class="row-sub">From ${plural(p.docIds.length, 'file')}${p.source === 'claude' ? ', written by Claude' : ', assembled offline'}${r.id === 'all' ? `, ${esc(scopeName(p.classId))}` : ''}</span>
            </a>
            <span class="row-date">${fmtDate(p.createdAt)}</span>
            <button class="icon-btn" data-action="delete-onepager" data-id="${p.id}" aria-label="Delete ${esc(p.title)}">${icon('trash', 16)}</button>
          </li>`,
            )
            .join('')}</ol>`
        : docs.length
          ? emptyNote('No one-pagers yet', 'Make one before an exam: pick the files it covers and get one dense sheet of key points, terms and formulas.')
          : ''
    }`;
}

function bestScore(t) {
  if (!t.attempts?.length) return null;
  return Math.max(...t.attempts.map((a) => Math.round((a.score / a.total) * 100)));
}

function renderTestList(r, tests, docs) {
  return `
    <div class="list-tools">
      <p class="hint">${docs.length ? 'Practice tests are written from the files you choose.' : 'Add files first, then build a practice test from them.'}</p>
      <button class="btn primary" data-action="new-test" ${docs.length ? '' : 'disabled'}>${icon('plus', 16)} New practice test</button>
    </div>
    ${
      tests.length
        ? `<ol class="rows">${tests
            .map((t) => {
              const best = bestScore(t);
              return `
          <li class="row">
            <a class="row-main" href="#/t/${t.id}">
              <span class="row-title">${esc(t.title)}</span>
              <span class="row-sub">${plural(t.questions.length, 'question')}${t.source === 'claude' ? ', written by Claude' : ', fill in the blank'}${r.id === 'all' ? `, ${esc(scopeName(t.classId))}` : ''}</span>
            </a>
            <span class="row-score">${best === null ? '<span class="hint">Not taken yet</span>' : `<span class="grade ${best >= 80 ? 'good' : ''}">${best}%</span><span class="hint">best of ${plural(t.attempts.length, 'try', 'tries')}</span>`}</span>
            <a class="btn quiet small" href="#/t/${t.id}">${t.attempts?.length ? 'Retake' : 'Start'}</a>
            <button class="icon-btn" data-action="delete-test" data-id="${t.id}" aria-label="Delete ${esc(t.title)}">${icon('trash', 16)}</button>
          </li>`;
            })
            .join('')}</ol>`
        : docs.length
          ? emptyNote('No practice tests yet', 'Build one from your stashed assignments and see what you still remember.')
          : ''
    }`;
}

// ---------------------------------------------------------------- document page
function backLink(classId, tab) {
  return `<a class="back" href="${classHash(classId || 'unsorted', tab)}">${icon('back', 16)} ${esc(scopeName(classId))}</a>`;
}

function renderDocPage(r) {
  const d = docById(r.id);
  if (!d) return emptyNote('This file no longer exists', 'It may have been deleted.', '<a class="btn" href="#/">Go to all files</a>');
  const busy = state.busy.has(d.id);
  const tab = (key, label) =>
    `<button class="tab ${state.docTab === key ? 'active' : ''}" data-doctab="${key}" ${state.docTab === key ? 'aria-current="true"' : ''}>${label}</button>`;
  const url = blobUrl(d);
  let body;
  if (state.docTab === 'original') {
    if (d.kind === 'pdf' && url) body = `<iframe class="original" src="${url}" title="${esc(d.name)}"></iframe>`;
    else if (d.kind === 'image' && url) body = `<img class="original-img" src="${url}" alt="${esc(d.name)}" />`;
    else body = d.text ? `<pre class="plain">${esc(d.text)}</pre>` : `<p class="hint">No preview for this file type.${d.extractError ? ` ${esc(d.extractError)}` : ''}</p>`;
  } else if (state.docTab === 'notes') {
    body = `
      <div class="spread"><div class="spread-main">
        <label class="sub" for="doc-notes">My notes</label>
        <textarea class="notes" id="doc-notes" placeholder="What the teacher stressed, what you got wrong, what to remember">${esc(d.notes || '')}</textarea>
        <p class="hint">Saved as you type. Notes show up on the review sheet.</p>
      </div></div>`;
  } else {
    const s = d.summary;
    body = `
      <div class="summary-bar">
        <button class="btn ${s?.source === 'claude' ? 'quiet' : 'primary'}" data-action="ai-summary" ${busy ? 'disabled' : ''}>
          ${busy ? '<span class="spinner light"></span> Summarizing' : `${icon('sparkle', 16)} ${s?.source === 'claude' ? 'Summarize again' : 'Summarize with Claude'}`}</button>
        ${d.text ? `<button class="btn quiet" data-action="quick-summary">Quick summary</button>` : ''}
        ${s ? `<span class="hint">${s.source === 'claude' ? 'Written by Claude' : 'Quick summary, picked from the text'} on ${fmtDate(s.at)}</span>` : ''}
      </div>
      ${
        s
          ? summaryBlocks(s)
          : `<p class="hint">${d.text ? 'No summary yet.' : d.kind === 'pdf' || d.kind === 'image' ? 'This file has no text layer, so it may be a scan or photo. Claude can still read it.' : 'This file has no readable text.'}</p>`
      }`;
  }
  return `
    <header class="page-head">
      <div class="title-block">
        ${backLink(d.classId)}
        <h1 class="page-title doc-title">${esc(stripExt(d.name))}</h1>
        <p class="page-sub">${KIND_LABEL[d.kind]}${d.pages ? `, ${plural(d.pages, 'page')}` : ''}, ${fmtSize(d.size)}, added ${fmtDate(d.addedAt)}</p>
      </div>
      <div class="head-actions">
        <label class="select-wrap"><span class="sr-only">Class</span>
          <select id="doc-class">
            <option value="">Unsorted</option>
            ${state.classes.map((x) => `<option value="${x.id}" ${x.id === d.classId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
          </select></label>
        ${url ? `<a class="icon-btn" href="${url}" download="${esc(d.name)}" aria-label="Download original">${icon('download', 18)}</a>` : ''}
        <button class="icon-btn" data-action="delete-doc" aria-label="Delete file">${icon('trash', 18)}</button>
      </div>
    </header>
    <nav class="tabs">${tab('summary', 'Summary')}${tab('original', 'Original')}${tab('notes', 'My notes')}</nav>
    <section class="tab-body">${body}</section>`;
}

// ---------------------------------------------------------------- one-pager page
function renderPagerPage(r) {
  const p = pagerById(r.id);
  if (!p) return emptyNote('This one-pager no longer exists', 'It may have been deleted.', '<a class="btn" href="#/">Go to all files</a>');
  const sources = p.docIds.map(docById).filter(Boolean);
  return `
    <header class="page-head no-print">
      <div class="title-block">${backLink(p.classId, 'onepagers')}</div>
      <div class="head-actions">
        <button class="btn quiet danger" data-action="delete-onepager" data-id="${p.id}">Delete</button>
        <button class="btn primary" data-action="print">${icon('print', 16)} Print one-pager</button>
      </div>
    </header>
    <article class="sheet">
      <header class="sheet-head">
        <h1 class="sheet-title">${esc(p.title)}</h1>
        <p class="sheet-from">${esc(scopeName(p.classId))}. From ${sources.map((d) => esc(stripExt(d.name))).join(', ') || plural(p.docIds.length, 'file')}.</p>
      </header>
      <div class="sheet-body">
        ${p.sections.map((s) => `<section class="sheet-sec"><h2>${esc(s.heading)}</h2><ul>${s.points.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>`).join('')}
        ${p.formulas?.length ? `<section class="sheet-sec box"><h2>Formulas</h2><ul class="formulas">${p.formulas.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></section>` : ''}
        ${p.key_terms?.length ? `<section class="sheet-sec"><h2>Terms</h2><dl class="sheet-terms">${p.key_terms.map((t) => `<div><dt>${esc(t.term)}</dt>${t.definition ? `<dd>${esc(t.definition)}</dd>` : ''}</div>`).join('')}</dl></section>` : ''}
        ${p.watch_out?.length ? `<section class="sheet-sec watch"><h2>Watch out for</h2><ul>${p.watch_out.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></section>` : ''}
      </div>
    </article>`;
}

// ---------------------------------------------------------------- test page
const PEN_CHECK = '<svg class="mark" viewBox="0 0 40 40" aria-hidden="true"><path class="pen-stroke" d="M8 21c3 2 6 6 8 10 4-9 10-17 18-24"/></svg>';
const PEN_CROSS =
  '<svg class="mark" viewBox="0 0 40 40" aria-hidden="true"><path class="pen-stroke" d="M10 9c6 7 13 15 21 23"/><path class="pen-stroke" d="M31 8C23 15 16 23 9 32"/></svg>';
const PEN_RING =
  '<svg class="score-ring" viewBox="0 0 220 120" aria-hidden="true"><path class="pen-stroke" d="M120 14c-46-6-98 8-104 42-6 36 54 56 104 52 48-4 92-22 88-54C204 22 158 8 104 16"/></svg>';

function norm(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function isCorrect(q, ans, selfMark) {
  if (q.type === 'short') {
    if (selfMark !== undefined) return selfMark;
    return norm(ans) && norm(ans) === norm(q.answer) ? true : undefined;
  }
  return ans !== undefined && norm(ans) === norm(q.answer);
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

function renderTestPage(r) {
  const t = testById(r.id);
  if (!t) return emptyNote('This test no longer exists', 'It may have been deleted.', '<a class="btn" href="#/">Go to all files</a>');
  if (!state.attempt || state.attempt.testId !== t.id) state.attempt = { testId: t.id, answers: {}, self: {}, submitted: false };
  const a = state.attempt;
  let result = '';
  if (a.submitted) {
    const { score, total, pending } = gradeAttempt(t, a);
    const pct = Math.round((score / total) * 100);
    result = `
      <div class="result">
        <div class="score-figure">${PEN_RING}<span class="score-num">${score}/${total}</span></div>
        <div class="result-text">
          <p class="result-line">${pending ? `Mark your ${plural(pending, 'short answer')} below to finish grading.` : pct >= 80 ? `${pct}%. You know this material.` : `${pct}%. Read the explanations below, then try again.`}</p>
          <div class="head-actions">
            <button class="btn quiet" data-action="retake">${icon('retake', 16)} Retake</button>
            ${a.saved ? '<span class="hint">Score saved</span>' : `<button class="btn primary" data-action="save-attempt" ${pending ? 'disabled' : ''}>Save score</button>`}
          </div>
        </div>
      </div>`;
  }
  return `
    <header class="page-head">
      <div class="title-block">
        ${backLink(t.classId, 'tests')}
        <h1 class="page-title">${esc(t.title)}</h1>
        <p class="page-sub">${plural(t.questions.length, 'question')}${t.attempts?.length ? `, best so far ${bestScore(t)}%` : ''}</p>
      </div>
    </header>
    ${result}
    <ol class="exam">${t.questions.map((q, i) => questionHTML(q, i, a)).join('')}</ol>
    ${a.submitted ? '' : `<div class="hand-in"><span id="answered">${Object.keys(a.answers).length} of ${t.questions.length} answered</span><button class="btn primary" data-action="submit-test">Check answers</button></div>`}`;
}

function questionHTML(q, i, a) {
  const ans = a.answers[i];
  const done = a.submitted;
  const res = done ? isCorrect(q, ans, a.self[i]) : null;
  const src = q.sourceDocId && docById(q.sourceDocId);
  const letters = q.type === 'tf' ? ['T', 'F'] : 'ABCDEFGH'.split('');
  let body;
  if (q.type === 'short') {
    body = `<label class="sr-only" for="q${i}">Your answer</label><textarea class="answer" id="q${i}" data-q="${i}" rows="2" placeholder="Your answer" ${done ? 'disabled' : ''}>${esc(ans || '')}</textarea>`;
  } else {
    body = `<div class="bubbles" role="radiogroup">${q.choices
      .map((ch, j) => {
        const chosen = ans !== undefined && norm(ans) === norm(ch);
        const right = done && norm(ch) === norm(q.answer);
        return `<label class="bubble-row ${chosen ? 'chosen' : ''} ${right ? 'right' : ''} ${done && chosen && !right ? 'wrong' : ''}">
          <input type="radio" name="q${i}" value="${esc(ch)}" data-q="${i}" ${chosen ? 'checked' : ''} ${done ? 'disabled' : ''} />
          <span class="bubble" aria-hidden="true">${letters[j]}</span><span>${esc(ch)}</span></label>`;
      })
      .join('')}</div>`;
  }
  let fb = '';
  if (done) {
    const ask =
      q.type === 'short' && res === undefined
        ? `<div class="self-mark"><span>Did you get it?</span><button class="btn quiet small" data-action="self" data-q="${i}" data-v="1">${icon('check', 14)} I got it</button><button class="btn quiet small" data-action="self" data-q="${i}" data-v="0">${icon('close', 14)} I missed it</button></div>`
        : '';
    fb = `<div class="feedback">
      ${q.type === 'short' ? `<p><strong>Model answer:</strong> ${esc(q.answer)}</p>` : res === false ? `<p><strong>Answer:</strong> ${esc(q.answer)}</p>` : ''}
      ${q.explanation ? `<p>${esc(q.explanation)}</p>` : ''}
      ${src ? `<p class="hint">From <a href="#/d/${src.id}">${esc(stripExt(src.name))}</a></p>` : ''}
      ${ask}</div>`;
  }
  const kind = { mcq: 'Multiple choice', tf: 'True or false', short: 'Short answer' }[q.type];
  return `<li class="q ${done ? (res === true ? 'is-right' : res === false ? 'is-wrong' : 'is-open') : ''}">
    <span class="q-margin">${done && res !== undefined && res !== null ? (res ? PEN_CHECK : PEN_CROSS) : ''}</span>
    <div class="q-body">
      <p class="q-prompt">${esc(q.prompt)} <span class="q-kind">${kind}</span></p>
      ${body}${fb}
    </div></li>`;
}

// ---------------------------------------------------------------- dialogs
function openDialog(html, onMount) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="shade" data-action="close-dialog"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">${html}</div></div>`;
  modalIn(root);
  const d = root.querySelector('.dialog');
  onMount?.(d);
  d.querySelector('.dialog-body input:not([type=checkbox]):not([type=radio]), .dialog-body select, .dialog-body button')?.focus();
}
const closeDialog = () => ($('#modal-root').innerHTML = '');
const dialogHead = (title) =>
  `<header class="dialog-head"><h2 id="dialog-title">${title}</h2><button class="icon-btn" data-action="close-dialog" aria-label="Close">${icon('close', 18)}</button></header>`;

function openGuide() {
  openDialog(`
    ${dialogHead('Getting started')}
    <div class="dialog-body">
      <p class="hint">Keep your graded work in one place, then study from it before the next test.</p>
      <ol class="steps">
        <li><strong>Make a class.</strong> Type a name like BIO 101 next to the plus sign under Classes.</li>
        <li><strong>Add your files.</strong> Drop PDFs, Word documents, text files or photos onto a class. Drag a file onto another class to move it.</li>
        <li><strong>Read the summary.</strong> Open a file for its main ideas and key terms, and add notes of your own.</li>
        <li><strong>Study from it.</strong> Inside a class, the review sheet collects every summary and note, and a one-pager condenses the files you pick.</li>
        <li><strong>Test yourself.</strong> Make a practice test from your files. Your scores are saved so you can see your progress.</li>
      </ol>
      <p class="hint">StashIt works without an account. Add a Claude key in Settings for fuller summaries and tests. Your stash lives only in this browser, so export a backup from Settings now and then.</p>
      <div class="head-actions guide-actions"><button class="btn primary" data-action="close-dialog">Got it</button></div>
    </div>`);
  // Opening a dialog focuses its button, which scrolls small screens to the end.
  $('#modal-root .dialog').scrollTop = 0;
  setSetting('seenGuide', true);
}

function openSettings(note = '') {
  openDialog(`
    ${dialogHead('Settings')}
    <div class="dialog-body">
      ${note ? `<p class="callout">${esc(note)}</p>` : ''}
      <h3 class="sub">Claude</h3>
      <p class="hint">StashIt works without an account: quick summaries are picked from your files' text and tests are fill in the blank.
      Add your own Anthropic API key and Claude writes full summaries, one-pagers and practice tests. The key is kept in this browser and only sent to Anthropic.
      Get one at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com</a>.</p>
      <form id="settings-form" class="form">
        <label>API key<input type="password" name="apiKey" value="${esc(state.settings.apiKey)}" placeholder="sk-ant-…" autocomplete="off" /></label>
        <label>Model<select name="model">${MODELS.map((m) => `<option value="${m.id}" ${m.id === state.settings.model ? 'selected' : ''}>${m.label}</option>`).join('')}</select></label>
        <div class="head-actions"><button class="btn primary" type="submit">Save settings</button>${state.settings.apiKey ? '<button class="btn quiet" type="button" data-action="clear-key">Remove key</button>' : ''}</div>
      </form>
      <h3 class="sub">Backup</h3>
      <p class="hint">Your stash lives only in this browser. Export a backup to keep it safe or move it to another computer.</p>
      <div class="head-actions">
        <button class="btn quiet" data-action="export">${icon('download', 16)} Export backup</button>
        <label class="btn quiet" for="import-input">${icon('upload', 16)} Import backup</label>
        <button class="btn quiet danger" data-action="wipe">Delete everything</button>
      </div>
    </div>`);
}

function filePicker(docs) {
  const usable = (d) => (d.text && d.text.length > 80) || d.kind === 'pdf' || d.kind === 'image';
  return `<fieldset><legend>Files to use</legend><div class="picks">${docs
    .map(
      (d) =>
        `<label class="pick"><input type="checkbox" name="doc" value="${d.id}" ${usable(d) ? 'checked' : ''} />${thumbHTML(d)}<span>${esc(stripExt(d.name))}</span></label>`,
    )
    .join('')}</div></fieldset>`;
}
function writerChoice() {
  return `<fieldset><legend>Written by</legend><div class="choices-inline">
    <label><input type="radio" name="mode" value="claude" ${hasAI() ? 'checked' : ''} /> Claude${hasAI() ? '' : ' <span class="hint">(add a key in Settings)</span>'}</label>
    <label><input type="radio" name="mode" value="offline" ${hasAI() ? '' : 'checked'} /> Offline, from your files</label></div></fieldset>`;
}

function openTestBuilder(scopeId) {
  openDialog(
    `${dialogHead('New practice test')}
    <form class="dialog-body form" id="test-form">
      ${filePicker(scopeDocs(scopeId))}
      <div class="form-row">
        <label>Questions<select name="count">${[5, 10, 15, 20, 30].map((n) => `<option ${n === 10 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>Difficulty<select name="difficulty"><option value="easy">Easy</option><option value="medium" selected>Medium</option><option value="hard">Exam level</option></select></label>
      </div>
      <fieldset><legend>Question types</legend><div class="choices-inline">
        <label><input type="checkbox" name="type" value="mcq" checked /> Multiple choice</label>
        <label><input type="checkbox" name="type" value="tf" checked /> True or false</label>
        <label><input type="checkbox" name="type" value="short" checked /> Short answer</label></div></fieldset>
      ${writerChoice()}
      <div class="head-actions"><button class="btn primary" type="submit" id="go">Write the test</button></div>
    </form>`,
    (d) =>
      $('#test-form', d).addEventListener('submit', (e) => {
        e.preventDefault();
        buildTest(scopeId, new FormData(e.target));
      }),
  );
}

function openPagerBuilder(scopeId) {
  openDialog(
    `${dialogHead('New one-pager')}
    <form class="dialog-body form" id="pager-form">
      ${filePicker(scopeDocs(scopeId))}
      <label><span>Focus <span class="hint">(optional)</span></span><input type="text" name="focus" placeholder="For example: Midterm 2, chapters 4 to 6" maxlength="120" /></label>
      ${writerChoice()}
      <div class="head-actions"><button class="btn primary" type="submit" id="go">Make the one-pager</button></div>
    </form>`,
    (d) =>
      $('#pager-form', d).addEventListener('submit', (e) => {
        e.preventDefault();
        buildPager(scopeId, new FormData(e.target));
      }),
  );
}

const pickedDocs = (form) => form.getAll('doc').map(docById).filter(Boolean);
function ownerClass(scopeId, docs) {
  if (scopeId !== 'all' && scopeId !== 'unsorted') return scopeId;
  const ids = new Set(docs.map((d) => d.classId || null));
  return ids.size === 1 ? [...ids][0] : null;
}
function setWorking(label) {
  const b = $('#go');
  b.disabled = true;
  b.innerHTML = `<span class="spinner light"></span> ${label}`;
  return (text) => {
    b.disabled = false;
    b.textContent = text;
  };
}

async function buildTest(scopeId, form) {
  const docs = pickedDocs(form);
  const types = form.getAll('type');
  if (!docs.length) return toast('Choose at least one file.', 'error');
  if (!types.length) return toast('Choose at least one question type.', 'error');
  const classId = ownerClass(scopeId, docs);
  const mode = form.get('mode');
  let questions;
  let title;
  if (mode === 'claude') {
    if (!hasAI()) return openSettings('Add your Claude API key to have Claude write tests.');
    const reset = setWorking('Claude is writing your test');
    try {
      const { aiQuiz } = await loadAI();
      ({ questions, title } = await aiQuiz({
        apiKey: state.settings.apiKey,
        model: state.settings.model,
        docs,
        count: Number(form.get('count')),
        types,
        difficulty: form.get('difficulty'),
      }));
    } catch (err) {
      reset('Write the test');
      return toast(err.message, 'error', 7000);
    }
  } else {
    questions = localQuiz(docs, Number(form.get('count')));
    if (!questions.length) return toast('Those files don’t have enough text for an offline test. Try Claude, or add more files.', 'error', 6000);
    title = `${scopeName(classId)} review, ${new Date().toLocaleDateString()}`;
  }
  const test = { id: uid(), classId, title, source: mode, docIds: docs.map((d) => d.id), questions, createdAt: Date.now(), attempts: [] };
  await saveTest(test);
  closeDialog();
  state.attempt = null;
  location.hash = `#/t/${test.id}`;
}

async function buildPager(scopeId, form) {
  const docs = pickedDocs(form);
  if (!docs.length) return toast('Choose at least one file.', 'error');
  const focus = String(form.get('focus') || '').trim();
  const classId = ownerClass(scopeId, docs);
  const mode = form.get('mode');
  let out;
  if (mode === 'claude') {
    if (!hasAI()) return openSettings('Add your Claude API key to have Claude write one-pagers.');
    const reset = setWorking('Claude is condensing your files');
    try {
      const { aiOnePager } = await loadAI();
      out = await aiOnePager({ apiKey: state.settings.apiKey, model: state.settings.model, docs, focus });
    } catch (err) {
      reset('Make the one-pager');
      return toast(err.message, 'error', 7000);
    }
  } else {
    out = localOnePager(docs, focus);
    if (!out.sections.length) return toast('Those files have no readable text to condense.', 'error', 6000);
    if (!focus) out.title = `${scopeName(classId)} one-pager`;
  }
  const pager = { id: uid(), classId, source: mode, docIds: docs.map((d) => d.id), focus, createdAt: Date.now(), ...out };
  await savePager(pager);
  closeDialog();
  location.hash = `#/p/${pager.id}`;
}

// ---------------------------------------------------------------- render
let lastView = '';
function render() {
  const r = route();
  $('#sidebar').innerHTML = renderSidebar();
  const page = $('#page');
  page.innerHTML =
    r.view === 'doc' ? renderDocPage(r) : r.view === 'test' ? renderTestPage(r) : r.view === 'onepager' ? renderPagerPage(r) : renderClassPage(r);
  const c = classById(r.view === 'class' ? r.id : currentScope());
  page.style.setProperty('--class', c ? c.color : 'var(--ink)');
  const viewKey = `${r.view}:${r.id}`;
  if (r.view === 'doc' && state.docTab === 'summary' && (state.sweep || viewKey !== lastView)) sweepHighlights(page);
  state.sweep = false;
  lastView = viewKey;
}
function renderKeepingSearch() {
  const pos = $('#search')?.selectionStart;
  render();
  const n = $('#search');
  if (n && pos != null) {
    n.focus();
    n.setSelectionRange(pos, pos);
  }
}

// ---------------------------------------------------------------- events
document.addEventListener('click', async (e) => {
  const dt = e.target.closest('[data-doctab]');
  if (dt) {
    state.docTab = dt.dataset.doctab;
    if (state.docTab === 'summary') state.sweep = true;
    return render();
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action === 'close-dialog' && el.classList.contains('shade') && e.target !== el) return;
  const r = route();
  switch (action) {
    case 'close-dialog':
      return closeDialog();
    case 'guide':
      return openGuide();
    case 'settings':
      return openSettings();
    case 'clear-key':
      state.settings.apiKey = '';
      await setSetting('apiKey', '');
      closeDialog();
      toast('Removed your API key');
      return render();
    case 'export': {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await exportAll());
      a.download = `stashit-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      return toast('Exported backup', 'ok');
    }
    case 'wipe':
      if (!confirm('Delete every class, file, one-pager and test in this browser? Export a backup first if you might want them.')) return;
      await Promise.all(['classes', 'docs', 'tests', 'onepagers'].map((s) => db.clear(s)));
      await load();
      closeDialog();
      toast('Deleted everything');
      location.hash = '#/';
      return render();
    case 'rename-class': {
      const c = classById(r.id);
      const name = prompt('Rename class', c.name);
      if (name && name.trim()) {
        c.name = name.trim();
        await db.put('classes', c);
        toast(`Renamed to ${c.name}`, 'ok');
        render();
      }
      return;
    }
    case 'delete-class':
      return deleteClass(r.id);
    case 'delete-doc': {
      const back = classHash(docById(r.id)?.classId || 'unsorted');
      if (await deleteDoc(r.id)) location.hash = back;
      return;
    }
    case 'ai-summary':
      return summarize(r.id, 'claude');
    case 'quick-summary':
      return summarize(r.id, 'quick');
    case 'summarize-all':
      for (const d of scopeDocs(el.dataset.scope).filter((x) => x.summary?.source !== 'claude')) await summarize(d.id, 'claude');
      return;
    case 'print':
      return window.print();
    case 'new-test':
      return openTestBuilder(currentScope());
    case 'new-onepager':
      return openPagerBuilder(currentScope());
    case 'delete-test': {
      const t = testById(el.dataset.id);
      if (t && confirm(`Delete the practice test ${t.title}?`)) {
        await db.del('tests', t.id);
        state.tests = state.tests.filter((x) => x.id !== t.id);
        toast('Deleted practice test');
        render();
      }
      return;
    }
    case 'delete-onepager': {
      const p = pagerById(el.dataset.id);
      if (p && confirm(`Delete the one-pager ${p.title}?`)) {
        await db.del('onepagers', p.id);
        state.onepagers = state.onepagers.filter((x) => x.id !== p.id);
        toast('Deleted one-pager');
        if (r.view === 'onepager') location.hash = classHash(p.classId || 'unsorted', 'onepagers');
        else render();
      }
      return;
    }
    case 'submit-test': {
      const t = testById(r.id);
      const left = t.questions.length - Object.keys(state.attempt.answers).length;
      if (left && !confirm(`${plural(left, 'question')} still blank. Check answers anyway?`)) return;
      state.attempt.submitted = true;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return markTest($('#page'));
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
      toast(`Saved score ${score}/${total}`, 'ok');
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
      closeDialog();
      toast('Imported backup', 'ok');
      render();
    } catch (err) {
      toast(err.message, 'error', 7000);
    }
    t.value = '';
  } else if (t.id === 'doc-class') {
    await moveDoc(route().id, t.value || null);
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
    const doc = docById(route().id);
    doc.notes = t.value;
    clearTimeout(notesTimer);
    notesTimer = setTimeout(() => db.put('docs', doc), 400);
  } else if (t.matches('textarea[data-q]')) {
    if (t.value.trim()) state.attempt.answers[t.dataset.q] = t.value;
    else delete state.attempt.answers[t.dataset.q];
    const test = testById(route().id);
    const n = $('#answered');
    if (n && test) n.textContent = `${Object.keys(state.attempt.answers).length} of ${test.questions.length} answered`;
  }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'new-class-form') {
    e.preventDefault();
    const c = await createClass(new FormData(e.target).get('name'));
    if (c) {
      toast(`Made the class ${c.name}`, 'ok');
      location.hash = classHash(c.id);
    }
  } else if (e.target.id === 'settings-form') {
    e.preventDefault();
    const f = new FormData(e.target);
    state.settings.apiKey = String(f.get('apiKey') || '').trim();
    state.settings.model = String(f.get('model'));
    await setSetting('apiKey', state.settings.apiKey);
    await setSetting('model', state.settings.model);
    closeDialog();
    toast('Saved settings', 'ok');
    render();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#modal-root').innerHTML) closeDialog();
});

// ---------------------------------------------------------------- drag and drop
const DOC_MIME = 'application/x-stashit-doc';
let dragDepth = 0;
const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const isDocDrag = (e) => [...(e.dataTransfer?.types || [])].includes(DOC_MIME);
const dropName = (id) => scopeName(id === 'all' ? 'unsorted' : id);
const clearHover = () => document.querySelectorAll('.drop-hover').forEach((x) => x.classList.remove('drop-hover'));

document.addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('[data-doc]');
  if (!row) return;
  e.dataTransfer.setData(DOC_MIME, row.dataset.doc);
  e.dataTransfer.effectAllowed = 'move';
  row.classList.add('dragging');
  document.body.classList.add('doc-dragging');
});
document.addEventListener('dragend', (e) => {
  e.target.closest?.('[data-doc]')?.classList.remove('dragging');
  document.body.classList.remove('doc-dragging');
  clearHover();
});
document.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add('file-dragging');
  $('#drop-target-name').textContent = dropName(currentScope());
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
  clearHover();
  const target = e.target.closest?.('[data-drop]');
  if (target) target.classList.add('drop-hover');
  if (isFileDrag(e)) $('#drop-target-name').textContent = dropName(target ? target.dataset.drop : currentScope());
  e.dataTransfer.dropEffect = isDocDrag(e) ? (target && target.dataset.drop !== 'all' ? 'move' : 'none') : 'copy';
});
document.addEventListener('drop', async (e) => {
  if (!isFileDrag(e) && !isDocDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('file-dragging', 'doc-dragging');
  clearHover();
  const target = e.target.closest?.('[data-drop]')?.dataset.drop;
  if (isDocDrag(e)) {
    if (!target || target === 'all') return;
    return moveDoc(e.dataTransfer.getData(DOC_MIME), target === 'unsorted' ? null : target);
  }
  const dest = target ?? currentScope();
  await addFiles(e.dataTransfer.files, dest === 'all' || dest === 'unsorted' ? null : dest);
});

window.addEventListener('hashchange', () => {
  const r = route();
  state.search = '';
  if (r.view !== 'test') state.attempt = null;
  if (r.view === 'doc') state.docTab = 'summary';
  render();
  window.scrollTo(0, 0);
});

// ---------------------------------------------------------------- boot
load()
  .then(async () => {
    render();
    backfillThumbs();
    if (!state.docs.length && !state.classes.length && !(await getSetting('seenGuide', false))) openGuide();
  })
  .catch((err) => {
    console.error(err);
    $('#page').innerHTML = emptyNote('StashIt couldn’t open its storage', `${esc(err.message)}. Private browsing windows can block storage; try a normal window.`);
  });

window.__stashit = { state };
