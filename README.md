# StashIt

A website for stashing your graded assignments so you can review them before tests.

- **Drag and drop** PDFs, Word docs (.docx), text files and images straight into the page.
- **Classes**: create a class (e.g. `BIO 101`) in the sidebar, then drop files onto it. Drag a file onto another class to move it.
- **Summaries**: every file gets a quick offline summary. With a Claude API key you get a full summary: an overview, key points, key terms with definitions, and topics likely to be on the test.
- **Practice tests**: build a test from any set of files in a class. Pick the number of questions, the difficulty and the question types (multiple choice, true/false, short answer). Scores are saved so you can see your progress.
- **Review sheet**: all summaries and your notes for a class on one printable page.
- **One-pagers**: pick files and an optional focus, and get a condensed study sheet that prints on one page: sections of key points, formulas, terms and common mistakes. Claude writes it, or StashIt builds a simpler one offline.
- **My notes**: add your own notes to any file.
- **Getting started guide**: new visitors see a short walkthrough on their first visit; reopen it any time from **Getting started** in the sidebar.

## Privacy

Everything is stored in your browser (IndexedDB). Nothing is uploaded to a server. Use **Settings → Export backup** to move your stash to another computer.

The AI features are optional. You supply your own Anthropic API key in Settings. It is saved only in your browser and sent only to `api.anthropic.com`. Without a key, StashIt still works: it makes extractive summaries and fill-in-the-blank tests from your files' text.

## Run it locally

```bash
npm install
```

```bash
npm run dev
```

Then open the URL Vite prints (usually http://localhost:5173).

## Build and deploy

```bash
npm run build
```

`dist/` is a fully static site, so you can host it anywhere. A GitHub Actions workflow (`.github/workflows/deploy.yml`) publishes it to GitHub Pages on every push to `main`. To turn it on, go to **Settings → Pages** in the repository and set **Source** to **GitHub Actions**.

## How it's built

- Vanilla JavaScript + [Vite](https://vite.dev); no framework.
- Styled like an annotated textbook: Literata for reading, Schibsted Grotesk for the interface, highlighter marks on key terms and red-pen grading. [GSAP](https://gsap.com) handles motion and respects reduced-motion settings.
- [`pdfjs-dist`](https://github.com/mozilla/pdf.js) extracts text from PDFs and [`mammoth`](https://github.com/mwilliamson/mammoth.js) from .docx files.
- [`@anthropic-ai/sdk`](https://github.com/anthropics/anthropic-sdk-typescript) calls Claude with structured JSON output for summaries and tests. Scanned PDFs with no text layer are sent as PDFs so Claude can read the pages.

| File | Purpose |
| --- | --- |
| `src/main.js` | UI, routing, drag and drop, test taking |
| `src/db.js` | IndexedDB storage and backup |
| `src/extract.js` | Text extraction from files |
| `src/local.js` | Offline summaries, quizzes and one-pagers |
| `src/ai.js` | Claude summaries, practice tests and one-pagers |
| `src/motion.js` | GSAP animations (file reflow, red-pen marking, highlighter) |
| `src/icons.js` | Lucide icons as inline SVG |
