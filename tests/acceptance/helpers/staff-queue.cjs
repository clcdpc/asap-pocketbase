'use strict';

const titleQueuePath = '/api/asap/staff/title-requests/queue';

function isEmailPreview(request, origin) {
  return request.method() === 'POST' && request.url() === origin + '/api/asap/staff/settings/email-preview';
}

function isReadRequest(request, origin) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return true;
  const url = new URL(request.url());
  return isEmailPreview(request, origin) || request.method() === 'POST' &&
    ([titleQueuePath, '/api/asap/staff/search'].includes(url.pathname) ||
      url.origin === origin && url.pathname === '/api/asap/staff/email-operations/search');
}

async function readTitlePage(request, origin, query, token) {
  if (!token) {
    const session = await request.get(origin + '/api/asap/staff/session', { maxRedirects: 0 });
    if (!session.ok()) return session;
    token = (await session.json()).antiforgeryToken;
  }
  return request.post(origin + titleQueuePath, {
    data: query, headers: { 'X-ASAP-Antiforgery': token }, maxRedirects: 0
  });
}

module.exports = { titleQueuePath, isReadRequest, isEmailPreview, readTitlePage };
