'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifyCollectionBorders(page, artifacts, state, system) {
  const reference = await page.locator('#patron-status-labels-heading').evaluate(legend =>
    getComputedStyle(legend.parentElement).borderTopColor.match(/\d+/g).map(Number));
  const groups = ['Status labels', ...(system ? ['System messages'] : []),
    'Publication options', 'Material formats', 'Custom fields', 'Format rules', 'Auto-claim rules'];
  const mismatches = [];
  for (const name of groups) {
    const group = page.getByRole('group', { name, exact: true });
    const label = `${state}/${name}`;
    const legend = group.locator(':scope > legend');
    await legend.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const { clip, start, end, disabled, visible } = await legend.evaluate(node => {
      const field = node.parentElement.getBoundingClientRect(), box = node.getBoundingClientRect();
      const heading = node.querySelector('[data-settings-owned-group]')?.getBoundingClientRect();
      const button = node.querySelector('button'), action = button?.getBoundingClientRect();
      const x = Math.round(field.left);
      return { clip: { x, y: Math.floor(box.top + scrollY), width: Math.round(field.right) - x, height: Math.ceil(box.height) },
        start: Math.round((heading ? heading.right + 7 : box.right) - x),
        end: Math.round((action?.width ? action.left - 7 : field.right) - x),
        disabled: button?.disabled, visible: Boolean(action?.width) };
    });
    if (disabled !== undefined) {
      assert.equal(visible, !system || ['Publication options', 'Format rules'].includes(name), label);
      assert.equal(disabled, name === 'Format rules', label);
    }
    const png = await page.screenshot({ clip, scale: 'css', path: path.join(artifacts, `${state}-${name}.png`) });
    // Check the actual paint at the native fieldset border, including its vertical alignment.
    const paint = await page.evaluate(async ({ image, reference, start, end }) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), c => c.charCodeAt(0))]));
      const { width, height } = bitmap;
      const context = new OffscreenCanvas(width, height).getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, width, height).data;
      const blue = (x, y) => reference.every((value, i) => pixels[4 * (width * y + x) + i] === value);
      const rows = Array.from({ length: height }, (_, y) => y).filter(y => blue(8, y));
      const gaps = [];
      for (let x = start + 1; x < end - 1; x++) {
        if (!rows.every(y => blue(x, y)) || blue(x, rows[0] - 1) || blue(x, rows.at(-1) + 1)) gaps.push(x);
      }
      return { thickness: rows.length, right: rows.every(y => blue(width - 8, y)),
        clear: rows.every(y => !blue(start - 4, y) && (end === width || !blue(end + 4, y))), firstMismatch: gaps[0] ?? null };
    }, { image: png.toString('base64'), reference, start, end });
    if (end <= start + 2 || paint.thickness !== 3 || !paint.right || !paint.clear || paint.firstMismatch !== null) {
      mismatches.push({ label, start, end, ...paint });
    }
  }
  assert.deepEqual(mismatches, [], 'The line must match the native border and leave the heading and action clear.');
};
