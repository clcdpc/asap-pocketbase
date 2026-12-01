'use strict';
const assert = require('node:assert/strict');

async function checkIncompleteDates(page, prefix, status, endpoint, readAfter) {
  const reads = [];
  const observe = request => {
    const url = new URL(request.url());
    if (url.pathname === endpoint) reads.push(url.searchParams);
  };
  page.on('request', observe);
  const sort = page.locator(`#${prefix}-sort`), originalSort = await sort.inputValue();
  for (const [field, bound] of [['from', 'fromUtc'], ['through', 'beforeUtc']]) {
    const input = page.locator(`#${prefix}-${field}`), original = await input.inputValue();
    const routeKey = prefix + (field === 'from' ? 'From' : 'Through');
    const readCount = reads.length;
    await input.focus();
    await input.press('ArrowLeft');
    await input.press('ArrowLeft');
    await input.press('Delete');
    assert.equal(await input.inputValue(), '');
    assert.equal(await input.evaluate(node => node.validity.badInput), true);
    assert.match(await status.textContent(), /Choose valid .* dates/);
    await sort.selectOption(originalSort === 'oldest' ? 'newest' : 'oldest');
    await page.locator('#refresh-operations').click();
    await page.waitForLoadState('networkidle');
    assert.equal(reads.length, readCount, `${prefix} must reject all reads while ${field} is incomplete`);
    assert.equal(new URL(page.url()).searchParams.get(routeKey), original);
    assert.equal(await input.evaluate(node => node.validity.badInput), true);
    await sort.selectOption(originalSort);
    if (field === 'through') {
      await input.focus();
      await input.press('ArrowLeft');
      await input.press('ArrowLeft');
      await input.press('ArrowRight');
      await input.press('Delete');
      await input.press('ArrowRight');
      await readAfter(() => input.press('Delete'));
      assert.equal(await input.evaluate(node => node.validity.badInput), false);
      assert.equal(await input.inputValue(), '');
      assert.equal(new URL(page.url()).searchParams.has(routeKey), false);
      assert.equal(reads.at(-1).has(bound), false);
    }
    await readAfter(() => input.fill(original));
    assert.ok(reads.at(-1).get(bound));
  }
  page.off('request', observe);
}

module.exports = { checkIncompleteDates };
