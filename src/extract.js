// Pull readable text out of dropped files so they can be summarized and quizzed.
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

let pdfjsPromise;
function loadPdfjs() {
  // Loaded on first PDF so the app itself starts fast.
  pdfjsPromise ??= import('pdfjs-dist').then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    return lib;
  });
  return pdfjsPromise;
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|html?|xml|tex|rtf|py|js|ts|java|c|cpp|h|cs|rb|go|rs|sql)$/i;

export function kindOf(file) {
  const n = file.name.toLowerCase();
  if (file.type === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (n.endsWith('.docx')) return 'docx';
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('text/') || TEXT_EXT.test(n)) return 'text';
  return 'other';
}

// Render page 1 to a small JPEG so the library shows real paper thumbnails.
async function renderThumb(pdf) {
  try {
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 360 / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport }).promise;
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch (err) {
    console.warn('Thumbnail failed', err);
    return null;
  }
}

export async function pdfThumbnail(blob) {
  const pdfjsLib = await loadPdfjs();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  return renderThumb(pdf);
}

async function pdfText(file) {
  const pdfjsLib = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const thumb = await renderThumb(pdf);
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    let lastY = null;
    const out = [];
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = item.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) {
        out.push(line);
        line = '';
      }
      line += item.str;
      if (item.hasEOL) {
        out.push(line);
        line = '';
      }
      lastY = y;
    }
    if (line) out.push(line);
    pages.push(out.join('\n'));
  }
  return { text: pages.join('\n\n').replace(/[ \t]+/g, ' ').trim(), pages: pdf.numPages, thumb };
}

async function docxText(file) {
  const mammoth = (await import('mammoth/mammoth.browser.js')).default;
  const res = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
  return { text: res.value.trim() };
}

export async function extractText(file) {
  const kind = kindOf(file);
  try {
    if (kind === 'pdf') return { kind, ...(await pdfText(file)) };
    if (kind === 'docx') return { kind, ...(await docxText(file)) };
    if (kind === 'text') return { kind, text: (await file.text()).trim() };
  } catch (err) {
    console.warn('Text extraction failed for', file.name, err);
    return { kind, text: '', error: String(err.message || err) };
  }
  return { kind, text: '' };
}
