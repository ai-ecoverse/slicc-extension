import {
  box,
  cream,
  dot,
  ease,
  gradient,
  ink,
  label,
  mint,
  pink,
  place,
  pointer,
  pop,
  shape,
  sparkle,
  yellow,
} from './draw.mjs';

export function backdrop(c, w, h, t) {
  c.fillStyle = gradient(c, 0, h, w, 0, '#301099', '#631bfa', '#8432ff');
  c.fillRect(0, 0, w, h);
  const wave = 18 * Math.sin(t);
  place(c, 0, 0, 1, 0, () => {
    c.scale(w / 1400, h / 560);
    c.translate(0, wave);
    shape(c, 'M-30 354 Q95 528 384 477 T870 586 L-30 600Z', '#3816be');
    shape(c, 'M-30 170 Q128 132 225 44 Q321 -43 445 -45 L-30 -45Z', '#4922cf');
    shape(c, 'M646 612 C827 441 864 4 1440 68 L1440 600Z', '#913bff');
    shape(c, 'M850 612 C1060 434 1319 526 1450 196 L1450 611Z', '#5219e4');
    shape(c, 'M-60 353 C209 674 422 351 790 614 M697 152 Q862 -61 1294 -62', null, '#b98bff55', 3);
  });
}

const scoop =
  'M36 22 C36 -2 86 -5 88 21 Q104 26 100 39 C110 49 100 64 87 64 Q66 86 46 67 C27 69 19 50 30 40 Q22 28 36 22Z';
export function cone(c, t) {
  const wafer = 'M39 60 L63 122 Q65 127 67 122 L90 60Z';
  for (const p of [wafer, scoop]) shape(c, p, cream, cream, 11);
  c.save();
  c.clip(shape(c, wafer, gradient(c, 47, 80, 83, 87, '#ffbd62', '#ff9a33')));
  for (let x = -25; x < 162; x += 17) {
    shape(c, `M${x} 60 l65 65 M${x} 60 l-65 65`, null, '#dc6d22', 2.2);
  }
  shape(c, scoop, '#aa3e2766', '#ad3b2755', 9);
  c.restore();
  shape(c, wafer, null, '#552046', 2.5);
  face(c, t, gradient(c, 42, 13, 77, 79, '#ffb9c6', '#ff8faa'));
}

function face(c, t, color) {
  const blink = Math.max(0, 1 - Math.abs((t % 3.3) - 2.5) / 0.11);
  const top = shape(c, scoop, color, '#552046', 2.6);
  c.save();
  c.clip(top);
  shape(c, 'M23 45 Q27 63 47 61 Q65 76 84 58 Q104 55 102 35 L110 69 L60 92 L21 69Z', '#df508959');
  c.restore();
  shape(c, 'M43 20 Q46 12 56 10 M62 9 L63 9', null, '#ffe1d3', 3.6);
  for (const [x, y] of [
    [48, 36],
    [77, 32],
  ]) {
    place(c, x, y, 1, 0, () => {
      c.scale(1, 1 - blink * 0.96);
      dot(c, 0, 0, 9, '#fffefa', ink, 1.35);
      const dx = 1.8 * Math.cos(t * 1.6);
      dot(c, dx, 0.7, 4.7, ink);
      dot(c, dx + 2, -1.5, 1.8, '#fffefa');
    });
  }
}

export function helper(c, t, x, y, scale, color, angle) {
  place(c, x, y + 5 * Math.sin(t * 2.5), scale, angle, () => {
    c.translate(-64, -38);
    shape(c, scoop, cream, cream, 10);
    face(c, t, color);
  });
}

function windowCard(c, color, front = false) {
  box(c, -211, -146, 422, 308, 28, ink, ink, 9);
  box(c, -211, -158, 422, 308, 28, color, ink, 9);
  if (!front) return;
  for (const x of [-179, -154, -129]) dot(c, x, -130, 7.5, ink);
  box(c, 113, -135, 66, 10, 5, ink);
  c.save();
  c.clip(
    box(c, -193, -104, 386, 236, 14, gradient(c, 0, -100, 0, 135, '#ff9b3d', '#ff5266'), ink, 7)
  );
  for (let i = 0; i < 14; i++) {
    place(c, 0, 32, 1, (i * Math.PI) / 7, () => shape(c, 'M0 0 L-24 -240 L22 -240Z', '#ffd04caa'));
  }
  c.restore();
}

function hero(c, t) {
  const drift = Math.sin(2 * t);
  const unfold = pop(t, -0.2, 0.9);
  place(c, -32 * unfold, 6, 1, -0.27 * unfold, () => windowCard(c, mint));
  place(c, 28 * unfold, 8, 1, 0.24 * unfold, () => windowCard(c, pink));
  place(c, 0, 0, 1, -0.055, () => windowCard(c, '#c7b2ff', true));
  place(c, -1, -36 + 8 * drift, 3.33 * (0.83 + 0.17 * unfold), 0.155 + 0.06 * drift, () => {
    c.translate(-64, -64);
    cone(c, t);
  });
  helper(c, t + 1, -153, 68, 1.54 * pop(t, 0.13), mint, -0.24);
  helper(c, t + 2, 158, 33, 1.47 * pop(t, 0.27), yellow, 0.23);
  place(c, -169, -72, pop(t, 0.29), -0.13, () => {
    box(c, -62, -42, 124, 84, 14, ink, cream, 7);
    shape(c, 'M-32 -16 L-12 0 L-32 16 M4 17 H34', null, mint, 10);
  });
  sparkle(c, 178, -77, 23 - drift * 4, cream);
  const click = 1 - ease(t, 0.1, 0.7);
  pointer(c, 116 + 24 * click, 106 + 18 * click + 6 * drift, 0.97, -0.17);
}

const confetti = [
  [0.067, 0.14, pink, 0.64],
  [0.247, 0.11, mint, -0.48],
  [0.411, 0.19, yellow],
  [0.51, 0.075, pink, 0.87],
  [0.918, 0.093, mint],
  [0.968, 0.28, yellow, -0.6],
  [0.967, 0.87, pink],
  [0.562, 0.925, yellow, -0.54],
  [0.1, 0.88, yellow],
  [0.35, 0.9, pink, -0.74],
  [0.487, 0.815, mint],
  [0.027, 0.67, mint, -0.52],
];

export function sprinkles(c, w, h, t, scale, edgesOnly = false) {
  confetti.forEach(([x, y, color, angle], i) => {
    if (edgesOnly && x > 0.07 && x < 0.93) return;
    const float = Math.sin(i + t * 2);
    place(c, x * w, y * h + float * 6, scale, 0.13 * float + (angle ?? 0), () => {
      if (angle) box(c, -19, -6, 38, 12, 6, color);
      else sparkle(c, 0, 0, 24 + 4 * float, color);
    });
  });
}

export function poster(c, w, h, t, end = false) {
  const small = w < 1000;
  const video = h > 600;
  const x = small ? 50 : 88;
  const y = h / 2 + (video ? (end ? -10 : -46) : small ? -4 : 28);
  backdrop(c, w, h, t);
  sprinkles(c, w, h, t, small ? 0.75 : 1);
  place(c, small ? 657 : video ? 1050 : 1031, h / 2 + 26, small ? 0.7 : video ? 1.07 : 1, 0, () =>
    hero(c, t)
  );
  place(c, x, y + 35 * (1 - pop(t, -0.24)), 1, 0, () => {
    c.letterSpacing = small ? '-4px' : '-7px';
    const size = small ? 137 : 221;
    label(c, 'SLICC', 3, size * 0.065, size, ink, 900);
    label(c, 'SLICC', 0, 0, size, cream, 900);
  });
  const enter = ease(t, 0.2, 0.45);
  place(c, x + 4, y + 22 * (1 - enter), 1, 0, () => {
    c.globalAlpha = enter;
    if (small) {
      label(c, 'Agentic OS in', 0, 76, 55, mint);
      label(c, 'your browser', 0, 136, 55, mint);
    } else if (end) {
      label(c, 'Add the extension', 0, 96, 65, mint);
      label(c, 'sliccy.ai', 0, 176, 56);
    } else if (video) {
      label(c, 'An operating system', 0, 86, 62, mint);
      label(c, 'for AI agents.', 0, 156, 62, mint);
      label(c, 'In your browser.', 0, 226, 62);
    } else {
      label(c, 'An agentic OS in your browser', 0, 82, 43, mint);
    }
  });
}
