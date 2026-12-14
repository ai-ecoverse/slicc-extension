import { loadImage } from '@napi-rs/canvas';
import {
  box,
  cream,
  dot,
  ease,
  gradient,
  ink,
  label,
  mint,
  mix,
  pink,
  place,
  pointer,
  pop,
  progress,
  sparkle,
  yellow,
} from './draw.mjs';
import { backdrop, cone, helper, poster, sprinkles } from './poster.mjs';

const icon = await loadImage(
  new URL('../extension/logos/sliccy-color-1scoops-128x128.png', import.meta.url)
);
const width = 1400;
const height = (width * 9) / 16;
const intro = 4;
const request = 9;
const team = 14;
export const shellStart = 20;
export const boardStart = 28;
const repeat = 36.5;
const close = 41;
export const duration = 45;

function tap(c, x, y, t, when, dx, dy) {
  const approach = 1 - ease(t, when - 1.3, 1.04);
  const leave = ease(t, when + 0.18, 0.44);
  const click = progress(t, when - 0.1, 0.36);
  if (approach === 1 || leave === 1) return;
  if (click > 0 && click < 1) dot(c, x, y, 14 + 63 * click, null, yellow, 12 * (1 - click));
  const size = 0.82 * (1 - 0.23 * Math.sin(Math.PI * click)) * (1 - leave);
  pointer(
    c,
    x + dx * approach + 84 * leave,
    y + dy * approach + 49 * leave,
    size * (1 - approach ** 3),
    -0.12
  );
}

function headline(c, t, start, end, text, size = 67) {
  const show = ease(t, start - 0.12, 0.4) - ease(t, end - 0.28, 0.28);
  if (show <= 0) return;
  place(c, 700, 104 - 120 * (1 - show), 1, 0, () => {
    c.globalAlpha = show;
    label(c, text, 0, 5, size, ink, 700, 'center');
    label(c, text, 0, 0, size, cream, 700, 'center');
  });
}

function shop(c, shop, t) {
  box(c, 0, 11, 520, 440, 28, ink, ink, 10);
  box(c, 0, 0, 520, 440, 28, '#c3adff', ink, 10);
  for (const x of [34, 59, 84]) dot(c, x, 38, 7, ink);
  box(c, 417, 8, 62, 60, 16, t >= 8.15 ? mint : cream, ink, 4);
  c.drawImage(icon, 423, 13, 50, 50);
  box(c, 13, 77, 494, 348, 17, '#29145e', ink, 6);
  c.save();
  c.clip(box(c, 14, 78, 492, 347, 16));
  const accent = shop.name === 'Pier' ? mint : yellow;
  for (let i = 0; i < 9; i++) box(c, 9 + i * 56, 44, 56, 79, 27, i % 2 ? cream : accent);
  c.restore();
  label(c, shop.name, 47, 196, 63, accent, 900);
  label(c, 'TUBS LEFT', 463, 189, 24, cream, 700, 'right');
  shop.items.forEach(({ name, count }, i) => {
    const y = 241 + 64 * i;
    box(c, 47, y - 29, 426, 2, 1, '#ffffff29');
    dot(c, 67, y + 4, 16, [yellow, mint, pink][i]);
    label(c, name, 105, y + 16, 38);
    label(c, String(count), 454, y + 16, 38, count < 3 ? pink : cream, 900, 'right');
  });
}

function shops(c, t, { inventory, typing }) {
  headline(c, t, intro, 6.4, 'Two ice cream shops. Two tabs.');
  headline(c, t, 6.4, request + 0.4, 'The extension connects SLICC to your tabs.', 56);
  const open = ease(t, 8.2, 0.55);
  inventory.forEach((store, i) => {
    const side = i * 2 - 1;
    const show = pop(t, intro - 0.13 + i * 0.24, 0.84);
    place(
      c,
      700 + 300 * side - 810 * open,
      429 + 6 * Math.sin(t * 2 + i),
      show,
      side * 0.055,
      () => {
        c.translate(-260, -220);
        shop(c, store, t);
        if (i === 1) tap(c, 453, 53, t, 8.15, -210, 248);
      }
    );
  });
  place(c, 1440 - 725 * open, 177, 1, 0, () => {
    box(c, 0, 0, 650, 532, 29, ink, '#c3adff', 8);
    c.drawImage(icon, 266, 100, 118, 118);
    label(c, 'SLICC', 325, 301, 65, cream, 900, 'center');
    c.drawImage(typing[0], 59, 315, 532, 205);
  });
}

function screen(c, image, x, y, w, accent, radius = 19, zoom = 0) {
  const sx = image.width * (254 / 774) * zoom;
  const sw = image.width - sx;
  const sh = (image.height * sw) / image.width;
  const h = (sh * w) / sw;
  const left = x - w / 2;
  const top = y - h / 2;
  box(c, left - 8, top + 3, w + 16, h + 16, radius + 9, ink, ink, 6);
  box(c, left - 6, top - 6, w + 12, h + 12, radius + 6, accent, ink, 6);
  c.save();
  c.clip(box(c, left, top, w, h, radius));
  c.drawImage(image, sx, 0, sw, sh, left, top, w, h);
  c.restore();
}

function composer(c, t, typing) {
  const index = Math.floor(progress(t, request + 0.34, 1.88) * (typing.length - 1));
  place(c, 700, 218 + 7 * Math.sin(t * 2), 1.1, 0.17 * Math.sin(t * 1.5), () => {
    c.translate(-64, -64);
    cone(c, t);
  });
  place(c, 699, 469, 0.96 + 0.04 * pop(t, request), 0, () => {
    screen(c, typing[index], 0, 0, 1140, '#c3adff', 55);
    tap(c, 460, 107, t, 13.29, 128, 132);
  });
  label(c, 'Ask in the side panel.', 700, 110, 67, cream, 700, 'center');
  sparkle(c, 455, 184, 31, mint);
  sparkle(c, 939, 175, 23, yellow);
}

function agents(c, t, images) {
  const first = team + 1;
  const second = team + 2.1;
  const focus = ease(t, 17, 1.55);
  const index = Number(t >= first) + Number(t >= second);
  headline(c, t, team, 16.9, 'The Cone leads your AI team.');
  headline(c, t, 16.9, shellStart + 0.4, 'Two Scoops work in parallel.');
  const w = mix(1070, 1110, focus);
  screen(c, images[index], 700, 435, w, '#c3adff');
  const x = 700 - w / 2;
  const y = 435 - (w * 411) / 1548;
  for (const [i, at] of [first, second].entries()) {
    const show = pop(t, at);
    helper(
      c,
      t + 1.3 * i,
      x - 11,
      y + w * (0.192 + i * 0.095),
      show,
      i ? yellow : mint,
      i ? 0.16 : -0.13
    );
  }
}

function shell(c, t, shots) {
  const index = [20.8, 21.6, 22.15, 22.8, 24.1].filter((at) => at <= t).length;
  const zoom = ease(t, 20.1, 1) - ease(t, 23.4, 0.95);
  headline(c, t, shellStart, 24, 'Real Bash. Right in the browser.');
  headline(c, t, 24, boardStart + 0.4, 'Two files become one stock list.');
  screen(c, shots[index], 700, 430, 1220, mint, 19, zoom);
  const show = ease(t, 25, 0.42);
  if (show) {
    place(c, 283, 565, show, 0, () => {
      box(c, -77, -18, 154, 36, 10, null, mint, 4);
      sparkle(c, 108, -12, 17 + 4 * Math.sin(t * 4), mint);
    });
  }
}

function board(c, t, images) {
  const click = 33.4;
  headline(c, t, boardStart, 32.25, 'SLICC builds a mini app: a Sprinkle.', 60);
  headline(c, t, 32.25, close + 0.5, 'One click shows what to churn.', 64);
  const zoom = ease(t, 34, 1.85);
  const w = 1055 + zoom * 25;
  screen(c, images[Number(t >= click)], 700, 443, w, pink);
  tap(c, 1067, 270, t, click, -291, 218);
  const show = pop(t, click + 0.26);
  helper(c, t, 151, 540, 1.75 * show, yellow, -0.12);
  helper(c, t + 1, 1249, 540, 1.75 * show, mint, 0.14);
}

function schedule(c, t, image) {
  headline(c, t, repeat, close + 0.4, 'Schedule a daily stock check.');
  const rise = ease(t, repeat, 1.32);
  const y = 318 + 270 * (1 - rise);
  place(c, 700, y, 1, 0, () => {
    for (let i = 0; i < 24; i++) {
      place(c, 0, 0, 1, t * 0.22 + (i * Math.PI) / 12, () => {
        box(c, -5, -174, 10, 38, 5, yellow);
      });
    }
    dot(c, 0, 0, 118, gradient(c, 0, -120, 0, 100, yellow, '#ff8256'), ink, 7);
    label(c, '8:00', 0, 10, 77, ink, 900, 'center');
    label(c, 'AM', 0, 60, 38, ink, 900, 'center');
  });
  screen(c, image, 700, 563, 1220, yellow);
}

function wipe(c, t, at) {
  if (Math.abs(t - at) > 0.4) return;
  const x = width * 0.5 + (t - at) * 5400;
  place(c, x, height / 2, 1, 0.17, () => {
    for (const [i, color] of [mint, pink, yellow].entries()) {
      box(c, -900 + i * 600, -700, 602, 1400, 0, color);
    }
  });
}

export function frame(c, t, media) {
  if (t < intro || t >= close) {
    poster(c, width, height, t >= close ? t - close : t, t >= close);
  } else {
    backdrop(c, width, height, t);
    sprinkles(c, width, height, t, 0.85, true);
    if (t < request) shops(c, t, media);
    else if (t < team) composer(c, t, media.typing);
    else if (t < shellStart) agents(c, t, media.agents);
    else if (t < boardStart) shell(c, t, media.shell);
    else if (t < repeat) board(c, t, media.board);
    else schedule(c, t, media.cron);
  }
  for (const at of [intro, request, team, shellStart, boardStart, repeat, close]) wipe(c, t, at);
}
