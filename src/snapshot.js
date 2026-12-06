(function (root) {
  'use strict';
  const L = (root.Looping = root.Looping || {});
  if (L.snapshot) return;

  const MAX_SELECTOR_LENGTH = 200;
  const MIN_SIDE_PX = 4;
  const SETTLE_MS = 350;

  // A selector arrives from a chat message, so it is validated before it is
  // ever handed to the page. Length is capped, and querySelector itself is the
  // judge of syntax; nothing is evaluated as code.
  function validateSelector(raw) {
    const selector = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!selector) return { error: 'The selector is empty.' };
    if (selector.length > MAX_SELECTOR_LENGTH) return { error: `The selector is too long (${selector.length} > ${MAX_SELECTOR_LENGTH} characters).` };
    return { selector };
  }

  // Intersects an element's box (CSS pixels, viewport coordinates) with the
  // viewport and reports what is actually capturable. `fraction` tells the
  // caller how much of the element is on screen so a half-hidden element is
  // reported honestly instead of passing as a full capture.
  function visibleRect(box, viewport) {
    const left = Math.max(0, box.left);
    const top = Math.max(0, box.top);
    const right = Math.min(viewport.width, box.left + box.width);
    const bottom = Math.min(viewport.height, box.top + box.height);
    const width = right - left;
    const height = bottom - top;
    const area = box.width * box.height;
    if (!(box.width > 0 && box.height > 0)) return { ok: false, reason: 'The element has no size (it is hidden or empty).' };
    if (width < MIN_SIDE_PX || height < MIN_SIDE_PX) return { ok: false, reason: 'The element is outside the visible area. It was not scrolled into view so your page stays as it is.' };
    return { ok: true, rect: { x: left, y: top, width, height }, fraction: (width * height) / area };
  }

  // Maps a CSS-pixel rectangle onto the captured bitmap. The bitmap is sized in
  // device pixels, so it differs from the viewport by devicePixelRatio (or by
  // whatever scale the browser used); the real ratio is taken from the sizes.
  function bitmapRect(rect, viewport, bitmap) {
    const sx = bitmap.width / viewport.width;
    const sy = bitmap.height / viewport.height;
    const x = Math.max(0, Math.round(rect.x * sx));
    const y = Math.max(0, Math.round(rect.y * sy));
    const width = Math.min(bitmap.width - x, Math.round(rect.width * sx));
    const height = Math.min(bitmap.height - y, Math.round(rect.height * sy));
    return { x, y, width: Math.max(1, width), height: Math.max(1, height) };
  }

  function fileName(label, selector, now) {
    const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const part = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
    const bits = ['looping', part(label) || 'tab', selector ? 'element' : 'view', stamp];
    return `${bits.join('-')}.png`;
  }

  function dataUrlToBytes(dataUrl) {
    const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl));
    if (!m) throw new Error('The browser returned an image in an unexpected format.');
    const binary = atob(m[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { bytes, type: `image/${m[1]}` };
  }

  Object.assign(L, {
    snapshot: { validateSelector, visibleRect, bitmapRect, fileName, dataUrlToBytes, SETTLE_MS, MAX_SELECTOR_LENGTH },
  });
})(globalThis);
