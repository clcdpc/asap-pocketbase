const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

// Queue controller stubs describe a population. The transport only delivers its accepted page.
exports.titleQueuePage = (input, { items, scope = input.scope, organizations = [] }, staffId = '20') => {
  const query = typeof input === 'string' ? JSON.parse(input) : input;
  const { status, claim, similarity, sort, search } = query;
  const statusCounts = {};
  for (const item of items) statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;
  const workflowTags = [...new Set(items.flatMap(item => item.workflowTags || []))];
  const tag = workflowTags.includes(query.tag) ? query.tag : 'all';
  const inClaim = item => claim === 'all' ||
    ((claim === 'mine' || claim === 'mine_unclaimed') && item.claimedByStaffUserId === staffId) ||
    ((claim === 'unclaimed' || claim === 'mine_unclaimed') && !item.claimedByStaffUserId);
  const suggestionClaimTotal = items.filter(item => item.status === 'suggestion' && inClaim(item)).length;
  const needle = search.trim().toLocaleLowerCase();
  const matching = items.filter(item => item.status === status && inClaim(item) &&
    (tag === 'all' || item.workflowTags?.includes(tag)) &&
    (status !== 'suggestion' || similarity === 'all' || (similarity === 'similar' ? item.relatedRequests?.count > 0 : item.relatedRequests?.count === 0)) &&
    (!needle || [item.title, item.author, item.nameFirst, item.nameLast, item.barcode, item.identifier, item.bibid, item.libraryOrgName]
      .some(value => value && String(value).toLocaleLowerCase().includes(needle))));
  const sortValue = {
    barcode: item => item.barcode || 'Not recorded', title: item => item.title,
    format: item => item.formatLabel || item.format || 'Not recorded', submitted: item => item.created || '',
    library: item => item.libraryOrgName, claim: item => item.claimedByDisplayName || 'Unclaimed',
    identifier: item => item.identifier || 'Not recorded'
  };
  matching.sort((left, right) => {
    for (const { column, direction } of sort) {
      const a = sortValue[column](left), b = sortValue[column](right);
      if (a !== b) return (a < b ? -1 : 1) * (direction === 'asc' ? 1 : -1);
    }
    return 0;
  });
  const pageSize = 25, total = matching.length;
  const page = Math.min(query.page, Math.max(1, Math.ceil(total / pageSize)));
  const anchorMatches = query.anchor ? items.some(item => item.id === query.anchor.id && item.status === status &&
    item.version === query.anchor.version) : null;
  return { scope: scope ?? query.scope, status, page, pageSize, total, statusCounts, suggestionClaimTotal, organizations,
    workflowTags, tag, anchorMatches, items: matching.slice((page - 1) * pageSize, page * pageSize) };
};

// Flat history responses are paged even in controller fixtures. Keep the query
// identity and safe display labels explicit when testing other controller work.
exports.queuePage = (path, result = { items: [] }) => {
  const scopeOrganizationId = Number(new URL(path, 'https://localhost').searchParams.get('organizationId') || 1);
  return { scopeOrganizationId, ...result, items: result.items.map(row => ({ scopeOrganizationId, ...row })) };
};

exports.organizationCatalog = (libraries = []) => [{ id: 1, name: 'System', organizationCodeId: 1,
  isActive: true, parentOrganizationId: null, version: 'system' }, ...libraries.map(row => ({
  parentOrganizationId: 1, version: 'library', organizationCodeId: 2, isActive: true, ...row }))];

exports.emailHistoryPage = (result, path) => {
  const query = new URL(path, 'https://localhost').searchParams;
  const scope = query.get('scope') || query.get('organizationId') || 'all';
  return { count: result.items.length, page: Number(query.get('page') || 1), pageSize: 25,
    scope: scope === '1' ? 'system' : scope, libraries: [], types: [], ...result,
    items: result.items.map((item, index) => ({ organizationId: ['system', 'all'].includes(scope) ? 1 : Number(scope),
      deliveryClass: 'business_event', status: 'pending', canRetry: false,
      createdUtc: new Date(Date.UTC(2026, 10, 1, 12, query.get('sort') === 'oldest' ? index : -index)).toISOString(), ...item })) };
};

exports.fixture = async journey => {
  const frontend = path.join(__dirname, '../../src/Asap.Web/Frontend');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-controller-'));
  const globals = new Map(['window', 'document', 'Node', 'HTMLElement', 'URLSearchParams', 'FormData', 'Event', 'fetch']
    .map(name => [name, Object.getOwnPropertyDescriptor(global, name)]));
  let dom;
  try {
    dom = new JSDOM(fs.readFileSync(path.join(frontend, 'staff/index.html'), 'utf8'),
      { url: 'https://localhost/staff/', pretendToBeVisual: true });
    fs.cpSync(path.join(frontend, 'staff'), path.join(temporary, 'staff'), { recursive: true });
    fs.cpSync(path.join(frontend, 'shared'), path.join(temporary, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
    Object.assign(global, { window: dom.window, document: dom.window.document, Node: dom.window.Node,
      HTMLElement: dom.window.HTMLElement, URLSearchParams: dom.window.URLSearchParams,
      FormData: dom.window.FormData, Event: dom.window.Event });
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    require('./confirmation.cjs').answerConfirmations(dom.window, () => true);
    const load = name => import(pathToFileURL(path.join(temporary, `staff/js/${name}.js`)).href);
    await journey({ dom, load, get: selector => dom.window.document.querySelector(selector) });
  } finally {
    dom?.window.close();
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(global, name, descriptor);
      else delete global[name];
    }
    const resolved = path.resolve(temporary);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('Unsafe fixture cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
};
