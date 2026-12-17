// Motion only answers what the person did: files landing, the drawer opening,
// and the red pen marking a test. Everything is skipped under reduced motion.
import { gsap } from 'gsap';
import { Flip } from 'gsap/Flip';
import { DrawSVGPlugin } from 'gsap/DrawSVGPlugin';

gsap.registerPlugin(Flip, DrawSVGPlugin);

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Re-render while animating sheets from their old spots to their new ones.
// New sheets drop in as if set down on the desk.
export function flipRender(render, { enter = true } = {}) {
  if (reduced()) return render();
  const state = Flip.getState('[data-flip-id]');
  render();
  Flip.from(state, {
    targets: '[data-flip-id]',
    duration: 0.45,
    ease: 'power2.inOut',
    absolute: true,
    onEnter: enter
      ? (els) =>
          gsap.fromTo(
            els,
            { opacity: 0, y: -28, rotation: () => gsap.utils.random(-5, 5) },
            { opacity: 1, y: 0, rotation: 0, duration: 0.55, ease: 'back.out(1.5)', stagger: 0.06 },
          )
      : undefined,
  });
}



export function modalIn(root) {
  if (reduced() || !root) return;
  gsap.fromTo(root.querySelector('.shade'), { opacity: 0 }, { opacity: 1, duration: 0.2 });
  gsap.fromTo(root.querySelector('.dialog'), { y: 18, opacity: 0 }, { y: 0, opacity: 1, duration: 0.35, ease: 'power3.out' });
}

// The red pen: circle the score, then tick or cross each question in order.
export function markTest(root) {
  const strokes = root.querySelectorAll('.pen-stroke');
  if (!strokes.length) return;
  if (reduced()) return gsap.set(strokes, { drawSVG: '100%' });
  const tl = gsap.timeline();
  tl.from('.score-figure', { opacity: 0, scale: 0.85, duration: 0.35, ease: 'back.out(2)' });
  tl.fromTo('.score-ring .pen-stroke', { drawSVG: '0%' }, { drawSVG: '100%', duration: 0.7, ease: 'power1.inOut' }, '<0.1');
  tl.fromTo(
    '.mark .pen-stroke',
    { drawSVG: '0%' },
    { drawSVG: '100%', duration: 0.22, ease: 'power1.out', stagger: 0.09 },
    '-=0.2',
  );
}

// The highlighter: sweep across each marked key phrase, left to right, in reading order.
export function sweepHighlights(root) {
  const marks = root?.querySelectorAll('mark.hl');
  if (!marks?.length || reduced()) return;
  gsap.fromTo(
    marks,
    { backgroundSize: '0% 100%' },
    { backgroundSize: '100% 100%', duration: 0.45, ease: 'power2.out', stagger: 0.12, delay: 0.15 },
  );
}
