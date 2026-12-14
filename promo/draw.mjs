import { fileURLToPath } from 'node:url';
import { GlobalFonts, Path2D } from '@napi-rs/canvas';

for (const weight of [500, 700, 900]) {
  const path = import.meta.resolve(`@fontsource/outfit/files/outfit-latin-${weight}-normal.woff2`);
  if (!GlobalFonts.registerFromPath(fileURLToPath(path), 'Outfit' + weight)) {
    throw new Error('Cannot load ' + path);
  }
}

export const ink = '#1d104b';
export const cream = '#fff5d9';
export const mint = '#66ffdf';
export const yellow = '#ffda55';
export const pink = '#ff84be';
export const mix = (a, b, t) => a + (b - a) * t;
export const progress = (t, start, duration) => Math.max(0, Math.min(1, (t - start) / duration));

export function ease(t, start, duration) {
  const p = progress(t, start, duration);
  return p * p * (3 - 2 * p);
}

export function pop(t, start, duration = 0.6) {
  const p = progress(t, start, duration) - 1;
  return 1 + 2.4 * p ** 3 + 1.4 * p ** 2;
}

export function place(c, x, y, scale, angle, paint) {
  if (scale <= 0) return;
  c.save();
  c.translate(x, y);
  c.rotate(angle);
  c.scale(scale, scale);
  paint();
  c.restore();
}

export function gradient(c, x, y, endX, endY, ...colors) {
  const g = c.createLinearGradient(x, y, endX, endY);
  colors.forEach((color, i) => {
    g.addColorStop(i / (colors.length - 1), color);
  });
  return g;
}

export function shape(c, path, fill, stroke, width) {
  const p = typeof path === 'string' ? new Path2D(path) : path;
  if (fill) {
    c.fillStyle = fill;
    c.fill(p);
  }
  if (stroke && width > 0) {
    c.strokeStyle = stroke;
    c.lineWidth = width;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.stroke(p);
  }
  return p;
}

export function box(c, x, y, w, h, r, ...style) {
  const p = new Path2D();
  p.roundRect(x, y, w, h, r);
  return shape(c, p, ...style);
}

export function dot(c, x, y, radius, ...style) {
  const p = new Path2D();
  p.arc(x, y, radius, 0, Math.PI * 2);
  return shape(c, p, ...style);
}

export function label(c, text, x, y, size, color = cream, weight = 700, align = 'left') {
  c.font = size + 'px Outfit' + weight;
  c.textAlign = align;
  c.fillStyle = color;
  c.fillText(text, x, y);
}

export function sparkle(c, x, y, r, color, angle = 0) {
  place(c, x, y, r / 20, angle, () => {
    shape(c, 'M0 -23 Q3 -3 19 0 Q3 3 0 23 Q-3 3 -19 0 Q-3 -3 0 -23Z', color);
  });
}

export function pointer(c, x, y, scale, angle = 0) {
  place(c, x, y, scale, angle, () => {
    const p = 'M0 0 L11 93 L34 70 L54 106 L74 95 L53 60 L85 55Z';
    c.translate(0, 7);
    shape(c, p, ink, ink, 11);
    c.translate(0, -7);
    shape(c, p, cream, ink, 10);
  });
}
