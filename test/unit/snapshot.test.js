import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, plain } from './helpers.js';

const S = loadLooping(['src/common.js', 'src/snapshot.js']).snapshot;
const VIEW = { width: 1000, height: 600 };

test('validateSelector rejects empty and over-long input and trims the rest', () => {
  assert.match(S.validateSelector('').error, /empty/);
  assert.match(S.validateSelector('   ').error, /empty/);
  assert.match(S.validateSelector(null).error, /empty/);
  assert.match(S.validateSelector('a'.repeat(S.MAX_SELECTOR_LENGTH + 1)).error, /too long/);
  assert.equal(S.validateSelector('  div.msg  ').selector, 'div.msg');
});

test('visibleRect keeps an element fully inside the viewport as it is', () => {
  const r = S.visibleRect({ left: 100, top: 50, width: 300, height: 200 }, VIEW);
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.rect), { x: 100, y: 50, width: 300, height: 200 });
  assert.equal(r.fraction, 1);
});

test('visibleRect clips an element that overflows and reports how much is visible', () => {
  const below = S.visibleRect({ left: 0, top: 500, width: 1000, height: 400 }, VIEW);
  assert.deepEqual(plain(below.rect), { x: 0, y: 500, width: 1000, height: 100 });
  assert.equal(below.fraction, 0.25);
  const above = S.visibleRect({ left: 0, top: -300, width: 500, height: 400 }, VIEW);
  assert.deepEqual(plain(above.rect), { x: 0, y: 0, width: 500, height: 100 });
  assert.equal(above.fraction, 0.25);
  const sides = S.visibleRect({ left: -50, top: 0, width: 200, height: 100 }, VIEW);
  assert.deepEqual(plain(sides.rect), { x: 0, y: 0, width: 150, height: 100 });
});

test('visibleRect refuses elements that are off screen or have no size, without asking to scroll', () => {
  const off = S.visibleRect({ left: 0, top: 900, width: 100, height: 100 }, VIEW);
  assert.equal(off.ok, false);
  assert.match(off.reason, /outside the visible area/);
  assert.match(off.reason, /not scrolled into view/);
  assert.equal(S.visibleRect({ left: 10, top: 10, width: 0, height: 50 }, VIEW).ok, false);
  assert.match(S.visibleRect({ left: 10, top: 10, width: 0, height: 50 }, VIEW).reason, /no size/);
  assert.equal(S.visibleRect({ left: 10, top: 10, width: 50, height: 0 }, VIEW).ok, false);
  assert.equal(S.visibleRect({ left: 998, top: 0, width: 100, height: 100 }, VIEW).ok, false, 'a 2px sliver is not worth a snapshot');
});

test('bitmapRect scales by the real ratio between the capture and the viewport', () => {
  const rect = { x: 100, y: 50, width: 300, height: 200 };
  assert.deepEqual(plain(S.bitmapRect(rect, VIEW, { width: 1000, height: 600 })), { x: 100, y: 50, width: 300, height: 200 });
  assert.deepEqual(plain(S.bitmapRect(rect, VIEW, { width: 2000, height: 1200 })), { x: 200, y: 100, width: 600, height: 400 }, 'retina');
  assert.deepEqual(plain(S.bitmapRect(rect, VIEW, { width: 1500, height: 900 })), { x: 150, y: 75, width: 450, height: 300 }, 'fractional scale');
});

test('bitmapRect never reaches outside the bitmap and never returns an empty box', () => {
  const edge = S.bitmapRect({ x: 900, y: 500, width: 200, height: 200 }, VIEW, { width: 1000, height: 600 });
  assert.ok(edge.x + edge.width <= 1000 && edge.y + edge.height <= 600);
  const tiny = S.bitmapRect({ x: 0, y: 0, width: 0.1, height: 0.1 }, VIEW, { width: 1000, height: 600 });
  assert.ok(tiny.width >= 1 && tiny.height >= 1);
  const neg = S.bitmapRect({ x: -5, y: -5, width: 50, height: 50 }, VIEW, { width: 1000, height: 600 });
  assert.ok(neg.x >= 0 && neg.y >= 0);
});

test('fileName is safe, descriptive and sortable', () => {
  const name = S.fileName('My Work/Tab!', 'div.x', Date.UTC(2026, 11, 5, 3, 4, 5));
  assert.equal(name, 'looping-my-work-tab-element-20261205-030405.png');
  assert.match(S.fileName('', '', 0), /^looping-tab-view-19700101-000000\.png$/);
  assert.doesNotMatch(S.fileName('../../etc/passwd', '', 1), /[\/\\]/);
  assert.ok(S.fileName('x'.repeat(200), '', 1).length < 80);
});

test('dataUrlToBytes decodes png and jpeg and rejects anything else', () => {
  const png = S.dataUrlToBytes('data:image/png;base64,iVBORw0KGgo=');
  assert.equal(png.type, 'image/png');
  assert.deepEqual(Array.from(png.bytes), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(S.dataUrlToBytes('data:image/jpeg;base64,/9j/4A==').type, 'image/jpeg');
  assert.throws(() => S.dataUrlToBytes('data:text/html;base64,PGI+'), /unexpected format/);
  assert.throws(() => S.dataUrlToBytes('not a data url'), /unexpected format/);
  assert.throws(() => S.dataUrlToBytes(undefined), /unexpected format/);
});
