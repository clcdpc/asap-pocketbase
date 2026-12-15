'use strict';
const assert = require('node:assert/strict');

async function api(t, method, url, data, status = 200) {
  // Page fetch uses the ordinary session/antiforgery and the runner's request
  // guard, including read-only mode. Do not install native-harness identities.
  const response = await t.page.evaluate(async ({ method, url, data }) => {
    const session = await (await fetch('/api/asap/staff/session')).json();
    const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json',
      'X-ASAP-Antiforgery': session.antiforgeryToken }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, text: await response.text() };
  }, { method, url, data });
  assert.equal(response.status, status, `Expected ${method} ${url} status`);
  return JSON.parse(response.text);
}

module.exports = { api };
