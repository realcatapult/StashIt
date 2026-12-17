// Lucide icons rendered to inline SVG strings, one consistent stroke.
import {
  Upload,
  Settings,
  Trash2,
  X,
  ArrowLeft,
  Printer,
  Sparkles,
  FileText,
  Plus,
  PenLine,
  Download,
  Search,
  BookOpen,
  Check,
  RotateCcw,
} from 'lucide';

const ICONS = {
  upload: Upload,
  settings: Settings,
  trash: Trash2,
  close: X,
  back: ArrowLeft,
  print: Printer,
  sparkle: Sparkles,
  file: FileText,
  plus: Plus,
  pen: PenLine,
  download: Download,
  search: Search,
  book: BookOpen,
  check: Check,
  retake: RotateCcw,
};

const attrs = (o) =>
  Object.entries(o)
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ');

export function icon(name, size = 18) {
  const node = ICONS[name];
  if (!node) return '';
  const inner = node.map(([tag, a]) => `<${tag} ${attrs(a)}/>`).join('');
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
