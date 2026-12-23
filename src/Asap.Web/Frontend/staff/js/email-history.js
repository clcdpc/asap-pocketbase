import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { historyDateBounds, listenHistoryDate } from './history-date-bounds.js';
import { element, dateTime } from './ui.js';
import { emailOperationStatusLabel, emailRowVersionBytes, hasValidEmailSentResult, utcTimestampKey } from './email-test.js';
import historyDetails from './email-history-details.json' with { type: 'json' };

const fields = ['search', 'scope', 'status', 'type', 'from', 'through', 'sort'];
const statuses = ['pending', 'sending', 'sent', 'failed', 'suppressed'];
const types = [{ value: 'business_event', label: 'Business event' },
  { value: 'staff_authorization_sensitive', label: 'Staff notification' },
  { value: 'operational_test', label: 'Operational test' }];
const canonicalId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
  (value.length < 19 || value.length === 19 && value <= '9223372036854775807');
const pageSize = 25;
const validScope = value => ['all', 'system'].includes(value) ||
  /^[1-9]\d{0,9}$/.test(value || '') && Number(value) > 1 && Number(value) <= 2147483647;

export function emailHistoryDateBounds(from, through, controls) {
  return historyDateBounds(from, through, 'Created', 'Created From', controls);
}

function readHistoryPage(data, scope, requestedPage = 1, query = new URLSearchParams(), term = query.get('search')) {
  const reference = query.get('reference'), status = query.get('status'), type = query.get('type');
  const from = query.get('fromUtc'), before = query.get('beforeUtc');
  const search = term?.trim().toLowerCase();
  const oldest = query.get('sort') === 'oldest';
  let previousDate, previousId;
  function matchesReview(row) {
    const created = utcTimestampKey(row.createdUtc);
    if (created === null) return false;
    const id = BigInt(row.id);
    if (previousDate !== undefined && (oldest ? created < previousDate || created === previousDate && id < previousId
      : created > previousDate || created === previousDate && id > previousId)) return false;
    previousDate = created; previousId = id;
    const typeLabel = types.find(type => type.value === row.deliveryClass)?.label;
    if (row.notificationLabel != null && row.notificationLabel !== typeLabel) {
      const automatic = row.notificationLabel === 'Automatic assignment notification';
      const subscription = row.notificationLabel === 'New patron purchase request notification';
      if (automatic !== (row.recipientAddressKind === 'automatic_assignment') ||
          subscription !== (row.recipientAddressKind === 'new_request') ||
          (automatic || subscription) && row.deliveryClass !== 'staff_authorization_sensitive') return false;
    }
    const codes = [row.lastErrorCode, row.suppressionReason].filter(code => code != null);
    if (codes.some(code => typeof code !== 'string' || !Object.hasOwn(historyDetails, code))) return false;
    const labels = [...new Set(codes.map(code => historyDetails[code]))];
    if (row.typeLabel !== undefined && row.typeLabel !== typeLabel ||
        row.detailLabels !== undefined && (!Array.isArray(row.detailLabels) || row.detailLabels.length !== labels.length ||
          row.detailLabels.some((label, index) => label !== labels[index])) ||
        row.detailLabel !== undefined && (labels.length ? row.detailLabel !== labels.join('; ')
          : row.detailLabel !== null && row.detailLabel !== 'Recorded detail unavailable')) return false;
    if (row.requestId != null && (!canonicalId(row.requestId) || row.organizationId === 1 || row.deliveryClass === 'operational_test') ||
        row.intendedRecipient != null && (typeof row.intendedRecipient !== 'string' || row.recipientRestricted !== false) ||
        row.recipientRestricted != null && typeof row.recipientRestricted !== 'boolean' ||
        ['scopeName', 'notificationLabel'].some(field => row[field] != null && typeof row[field] !== 'string')) return false;
    return !search || row.id === search || row.requestId && [row.requestId, `#${row.requestId}`].includes(search) ||
      search.includes('@') && row.intendedRecipient?.trim().toLowerCase() === search ||
      [row.deliveryClass, typeLabel, ...codes, ...labels].some(value => value.toLowerCase().includes(search));
  }
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(data?.count / pageSize)));
  if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.count) || data.count < 0 ||
      data.page !== page || data.pageSize !== pageSize || data.scope !== scope ||
      data.items.length !== Math.min(pageSize, data.count - (page - 1) * pageSize) ||
      new Set(data.items.map(item => item?.id)).size !== data.items.length || reference && data.count > 1 ||
      data.items.some(item => !canonicalId(item?.id) || !Number.isInteger(item.organizationId) ||
        item.organizationId < 1 || item.organizationId > 2147483647 ||
        scope !== 'all' && item.organizationId !== (scope === 'system' ? 1 : Number(scope)) ||
        !statuses.includes(item.status) || !types.some(type => type.value === item.deliveryClass) ||
        Object.hasOwn(item, 'versionConflict') ||
        !hasValidEmailSentResult(item) ||
        typeof item.canRetry !== 'boolean' ||
        item.canRetry && (item.status !== 'failed' || item.lastErrorCode !== 'mail_not_configured' || item.suppressionReason != null) ||
        reference && item.id !== reference || status && item.status !== status || type && item.deliveryClass !== type || !matchesReview(item) ||
        from && !(Date.parse(item.createdUtc) >= Date.parse(from)) || before && !(Date.parse(item.createdUtc) < Date.parse(before)))) {
    throw new Error('Email history returned an unreadable response. Refresh operations to try again.');
  }
  return data;
}

function retryVersionError(data) {
  return data.items.some(row => row.canRetry === true && emailRowVersionBytes(row.version) === null)
    ? new Error('Email history returned an unreadable retry version. Refresh operations to try again.') : null;
}

export function requireEmailHistoryPage(data, scope, page, query) {
  readHistoryPage(data, scope, page, query);
  const error = retryVersionError(data);
  if (error) throw error;
  return data;
}

const recipientLabel = row => row.recipientRestricted ? 'Recipient restricted' : row.intendedRecipient || 'Recipient not recorded';

function readDetail(data, listed) {
  const row = data?.operation;
  if (!row || row.id !== listed.id || row.organizationId !== listed.organizationId ||
      emailRowVersionBytes(row.version) === null || typeof row.recipientRestricted !== 'boolean' ||
      !Number.isSafeInteger(row.attemptCount) || row.attemptCount < 0 || typeof data.incompleteHistory !== 'boolean' ||
      ['subject', 'preview', 'fromAddress', 'fromName', 'providerMessageId'].some(field =>
        data[field] !== null && typeof data[field] !== 'string') ||
      row.recipientRestricted && (data.subject !== null || data.preview !== null) ||
      ['lastAttemptUtc', 'nextAttemptUtc', 'deliveredUtc', 'suppressedUtc'].some(field =>
        data[field] !== null && utcTimestampKey(data[field]) === null) ||
      data.deliveredUtc && (row.status !== 'sent' || row.deliveryMode !== 'postmark')) {
    throw new Error('Unreadable email details.');
  }
  return row;
}

function messageContent(data, openRequest) {
  const row = data.operation;
  const facts = element('dl', { className: 'email-facts' });
  function add(label, value) {
    facts.append(element('div', {}, [element('dt', { text: label }), element('dd', {}, value || 'Not recorded')]));
  }
  const when = (label, value) => {
    if (value) add(label, element('time', { datetime: value, text: dateTime(value) }));
  };
  add('To', recipientLabel(row));
  add('Sender name', data.fromName);
  add('From', data.fromAddress);
  add('Scope', row.scopeName);
  add('Notification', row.notificationLabel);
  if (row.requestId) {
    const link = element('a', { text: `Open request #${row.requestId}`,
      href: `/staff/?stage=suggestion&scope=${row.organizationId}&request=${row.requestId}` });
    link.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openRequest(row, link);
    });
    add('Purchase request', link);
  }
  add('Status', emailOperationStatusLabel(row));
  add('Delivery mode', ({ postmark: 'Postmark', postmark_sandbox: 'Postmark sandbox', file: 'File capture',
    non_delivery: 'Non-delivery' })[row.deliveryMode]);
  add('Attempts', String(row.attemptCount));
  when('Created', row.createdUtc);
  when('Last attempt', data.lastAttemptUtc);
  when(row.attemptCount || data.lastAttemptUtc ? 'Next retry' : 'Next attempt', data.nextAttemptUtc);
  when(row.deliveryMode === 'postmark' ? 'Provider accepted' : 'Result recorded', row.sentUtc);
  when('Suppressed', data.suppressedUtc);
  when('Provider recorded delivery', data.deliveredUtc);
  if (data.providerMessageId) add('Provider message ID', data.providerMessageId);
  if (row.detailLabel) add('Recorded reason', row.detailLabel);
  const summary = element('div', {}, facts);
  if (row.status === 'sent' && !data.deliveredUtc) {
    summary.append(element('p', { text: ['file', 'postmark_sandbox', 'non_delivery'].includes(row.deliveryMode)
      ? 'No live email was sent.' : 'Delivery is unconfirmed. Provider acceptance does not confirm mailbox delivery.' }));
  }
  summary.append(element('p', { className: 'operations-meta',
    text: `Times use ${Intl.DateTimeFormat().resolvedOptions().timeZone}.${data.incompleteHistory ? ' This history is incomplete.' : ''}` }));
  if (row.recipientRestricted) {
    summary.append(element('p', { text: 'Subject and message restricted for this recipient.' }));
  } else {
    summary.append(element('h3', { text: 'Recorded subject' }),
      element('div', { className: 'email-preview', text: data.subject ?? 'Subject unavailable or expired.' }),
      element('h3', { text: 'Message preview' }),
      element('div', { className: 'email-preview', text: data.preview ?? 'Message unavailable or expired.' }));
  }
  return summary;
}

export function createEmailHistory({ root, sessionIdentity, currentEntry = () => null, request = authorizedJson, onRouteChange = () => {}, onOpenRequest,
  selectSnapshot = row => row, onRetry = () => {}, onInvalidate = () => {}, onRows = () => {}, isVisible = () => true }) {
  const get = id => root.querySelector(`#email-${id}`);
  const dom = Object.fromEntries(['search', 'status', 'type', 'from', 'through', 'sort', 'filters', 'clear',
    'history-status', 'count', 'page', 'prev', 'next', 'timezone', 'reference-context', 'reference-value', 'reference-clear',
    'detail', 'detail-close', 'detail-title', 'detail-status', 'detail-content']
    .map(id => [id, get(id)]));
  dom.scope = get('view-scope'); dom.results = get('operations-table');
  const reads = createLatestLoad(), events = new window.AbortController();
  let owner = null, active = false, disposed = false, searchTimer = null, page = 1, blocked = false, projection = null, failure = null;
  let invalidFilters = false;
  let revision = 0;
  let selected = null, entry = null, searches = new WeakMap();
  const defaults = () => ({ search: '', scope: sessionIdentity.preferences()?.role === 'super_admin' ? 'all'
    : String(sessionIdentity.preferences()?.organizationId || ''), status: '', type: '', from: '', through: '', sort: 'newest', reference: '' });
  let filters = defaults();
  dom.timezone.textContent = `Created dates and times use ${Intl.DateTimeFormat().resolvedOptions().timeZone}. Through includes the whole local day.`;
  function choices(control, options, selected) {
    control.replaceChildren(...options.map(item => element('option', { value: item.value, text: item.label })));
    if (selected && !options.some(item => String(item.value) === selected)) {
      control.append(element('option', { value: selected, text: `Selected library ${selected}` }));
    }
    control.value = selected;
  }
  function scopeChoices(libraries = []) {
    const own = String(sessionIdentity.preferences()?.organizationId || '');
    choices(dom.scope, sessionIdentity.preferences()?.role === 'super_admin'
      ? [{ value: 'all', label: 'All libraries and system' }, { value: 'system', label: 'System only' },
        ...libraries.map(item => ({ value: String(item.id), label: item.name }))]
      : [{ value: own, label: libraries.find(item => String(item.id) === own)?.name || 'My library' }], filters.scope);
    dom.scope.disabled = sessionIdentity.preferences()?.role !== 'super_admin';
  }
  function focusedResult() {
    if (!active || !isVisible() || !sessionIdentity.isCurrent(owner)) return null;
    const focused = document.activeElement;
    if (selected && dom.detail.contains(focused)) return { id: selected.id };
    if (!dom.results.contains(focused)) return null;
    const { emailReference, emailRetryId } = focused.dataset;
    if (canonicalId(emailReference)) return { id: emailReference };
    const retry = projection?.data.items.find(row => row.id === emailRetryId);
    return retry ? { id: retry.id, retry } : null;
  }
  function focusReference(id) {
    (dom.results.querySelector(`[data-email-reference="${id}"]`) || dom.results).focus();
  }
  function restoreResult({ id, retry }) {
    if (!retry) return focusReference(id);
    const row = projection.data.items.find(item => item.id === id);
    const button = dom.results.querySelector(`[data-email-retry-id="${id}"]:enabled`);
    if (button && row?.version === retry.version && row.organizationId === retry.organizationId &&
        selectSnapshot(row) === row) button.focus();
    else dom.results.focus();
  }
  function clearProjection(message = 'Email history has not been loaded for this context.') {
    const target = focusedResult();
    closeDetail(false);
    if (target) dom.results.focus();
    revision++;
    onInvalidate();
    reads.begin('history').abort(); projection = null; failure = null; invalidFilters = false;
    dom.results.replaceChildren(element('p', { className: 'operations-empty', text: message }));
    dom.results.removeAttribute('aria-busy'); dom.count.textContent = ''; dom.page.textContent = '';
    dom['history-status'].textContent = ''; dom['history-status'].classList.remove('error');
    dom.prev.disabled = true; dom.next.disabled = true;
    scopeChoices(); choices(dom.type, [{ value: '', label: 'All types' }, ...types], filters.type);
    return target;
  }
  function sync() {
    for (const field of fields.filter(field => field !== 'scope')) dom[field].value = filters[field];
    scopeChoices();
    syncReference();
  }
  function syncReference() {
    dom['reference-context'].hidden = !filters.reference;
    dom['reference-value'].textContent = filters.reference ? `Showing exact email operation ${filters.reference}.` : '';
  }
  function route() {
    const { search, ...shareable } = filters;
    return { ...shareable, page };
  }
  function queryKey() { return JSON.stringify([filters, page]); }
  function changed() { onRouteChange({ replace: true }); }
  function rememberSearch() {
    if (!entry || !sessionIdentity.isCurrent(owner)) return;
    if (filters.search) searches.set(entry, { scope: filters.scope, search: filters.search });
    else searches.delete(entry);
  }
  function savedSearch() {
    const saved = entry?.isRetained() && sessionIdentity.isCurrent(owner) && searches.get(entry);
    return saved?.scope === filters.scope ? saved.search : '';
  }
  function acceptPush() {
    // A section push adopts the mounted query, including any read in progress.
    // It can displace the previous entry without retiring the visible view.
    entry = currentEntry();
    rememberSearch();
  }
  function setStaff(staff) {
    owner = staff;
    entry = null;
    searches = new WeakMap();
    setRoute();
  }
  function setRoute(value = {}, { restore = false } = {}) {
    window.clearTimeout(searchTimer); filters = defaults(); page = 1;
    for (const field of [...fields, 'reference']) if (typeof value[field] === 'string') filters[field] = value[field];
    if (filters.scope === '1') filters.scope = 'system';
    if (sessionIdentity.preferences()?.role !== 'super_admin' || !validScope(filters.scope)) filters.scope = defaults().scope;
    if (restore) {
      entry = currentEntry();
      filters.search = savedSearch();
    } else rememberSearch();
    if (!statuses.includes(filters.status)) filters.status = '';
    if (!types.some(type => type.value === filters.type)) filters.type = '';
    if (!['newest', 'oldest'].includes(filters.sort)) filters.sort = 'newest';
    if (!canonicalId(filters.reference)) filters.reference = '';
    if (/^[1-9]\d{0,7}$/.test(String(value.page || ''))) page = Number(value.page);
    clearProjection(); sync();
  }
  function closeDetail(restore = true) {
    if (!selected) return;
    const { id, load } = selected;
    selected = null;
    load.abort();
    dom.detail.close();
    dom['detail-content'].replaceChildren();
    dom['detail-status'].textContent = '';
    if (restore && active && isVisible() && sessionIdentity.isCurrent(owner)) {
      focusReference(id);
    }
  }
  async function openDetail(listed, rendered) {
    closeDetail(false);
    const load = reads.begin('detail');
    selected = { id: listed.id, load };
    const current = () => load.isCurrent() && projection === rendered && sessionIdentity.isCurrent(rendered.owner) &&
      active && isVisible() && dom.detail.open && queryKey() === rendered.query;
    dom['detail-title'].textContent = `Email ${listed.id}`;
    dom['detail-status'].textContent = 'Loading email details…';
    dom.detail.showModal();
    dom.detail.scrollTop = 0;
    dom['detail-close'].focus();
    async function openRequest(row, link) {
      if (!current() || link.getAttribute('aria-disabled') === 'true') return;
      link.setAttribute('aria-disabled', 'true');
      dom['detail-status'].textContent = 'Opening request…';
      await onOpenRequest({ id: row.requestId, opener: link, isCurrent: current, signal: load.signal });
      if (current()) {
        link.removeAttribute('aria-disabled');
        dom['detail-status'].textContent = 'The request could not be opened.';
      }
    }
    try {
      const data = await request(`/api/asap/staff/email-operations/${listed.id}/detail?scope=${filters.scope}`, { signal: load.signal });
      if (!current()) return;
      const row = readDetail(data, listed);
      // A detail is never retry evidence. Retire obsolete list authority if the
      // message, its library, or recipient visibility changed in the meantime.
      const snapshot = selectSnapshot(listed);
      if (snapshot.version !== row.version || snapshot.status !== row.status ||
          ['organizationVersion', 'intendedRecipient', 'recipientRestricted', 'notificationLabel', 'scopeName',
            'requestId', 'deliveryClass', 'deliveryMode', 'createdUtc', 'sentUtc', 'detailLabel', 'attemptCount', 'canRetry']
            .some(key => row[key] !== listed[key])) {
        clearProjection('This email changed. Refresh Operations to review the current history.');
        dom.results.focus();
        return;
      }
      dom['detail-content'].replaceChildren(messageContent(data, openRequest));
      dom['detail-status'].textContent = 'Email details loaded.';
    } catch (error) {
      if (current() && !isAbortError(error)) {
        dom['detail-status'].textContent = 'Email details are unavailable. Close this panel and refresh Operations.';
      }
    }
  }
  function render() {
    if (!projection || !active || !sessionIdentity.isCurrent(projection.owner) || projection.query !== queryKey()) return;
    const rendered = projection;
    const data = projection.data;
    const table = element('table', { 'aria-label': 'Email operations history' });
    const head = element('thead'), headings = element('tr'), body = element('tbody');
    for (const label of ['Reference', 'Created', 'Status', 'Type / detail', 'Library / recipient', 'Action']) headings.append(element('th', { scope: 'col', text: label }));
    head.append(headings);
    for (const listed of data.items) {
      const row = selectSnapshot(listed), tr = element('tr');
      const action = !failure && row.status === 'failed' && row.canRetry === true
        ? element('button', { className: 'secondary-button', type: 'button', text: 'Retry', disabled: blocked, 'data-email-retry-id': row.id })
        : element('span', { text: 'No action' });
      if (action.tagName === 'BUTTON') action.addEventListener('click', () => {
        if (projection !== rendered || blocked || !active || !sessionIdentity.isCurrent(rendered.owner) || rendered.query !== queryKey()) return;
        // An exact poll can advance after rendering. Recheck the whole snapshot
        // before dispatch so an old list button never revives retry permission.
        if (selectSnapshot(listed) !== listed) { render(); return; }
        void retryWithFocus(listed, action);
      });
      const link = element('a', { href: `/staff/?stage=operations&opSection=email&emailScope=${filters.scope}&emailReference=${row.id}`,
        'data-email-reference': row.id, 'aria-label': `View email ${row.id}`, 'aria-haspopup': 'dialog', text: row.id });
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (projection === rendered && active && isVisible() && sessionIdentity.isCurrent(rendered.owner) &&
            rendered.query === queryKey()) void openDetail(listed, rendered);
      });
      tr.append(element('td', {}, link),
        element('td', {}, element('time', { text: dateTime(row.createdUtc), datetime: row.createdUtc })),
        element('td', { text: emailOperationStatusLabel(row) }),
        element('td', {}, [element('div', { text: row.notificationLabel || row.typeLabel || types.find(type => type.value === row.deliveryClass)?.label || 'Unknown message type' }),
          row.detailLabel ? element('div', { className: 'operations-meta', text: row.detailLabel }) : null]),
        element('td', {}, [element('div', { text: row.scopeName || (row.organizationId === 1 ? 'System' : `Library ${row.organizationId}`) }),
          element('div', { className: 'operations-meta', text: recipientLabel(row) })]), element('td', {}, action));
      body.append(tr);
    }
    if (!data.items.length) body.append(element('tr', {}, element('td', { colspan: '6', text: 'No email operations match these filters.' })));
    // Queue and lock updates can change eligibility. Hand off only the focus we still own.
    const target = !selected && focusedResult();
    table.append(head, body); dom.results.replaceChildren(table);
    if (target) restoreResult(target);
  }
  async function retryWithFocus(listed, button) {
    const capturedOwner = owner, captured = queryKey(), capturedEntry = entry;
    const restore = document.activeElement === button;
    let focusMoved = false;
    const moved = () => { focusMoved = true; };
    // The results region survives both command locking and the authoritative
    // follow-up load. A removed Retry button must not drop keyboard focus.
    if (restore) { dom.results.focus(); document.addEventListener('focusin', moved, { signal: events.signal }); }
    try {
      await onRetry(listed);
    } finally {
      document.removeEventListener('focusin', moved);
      if (restore && !focusMoved && !disposed && active && isVisible() && sessionIdentity.isCurrent(capturedOwner) &&
          capturedEntry === entry && captured === queryKey() && document.activeElement === dom.results) {
        const retry = [...dom.results.querySelectorAll('[data-email-retry-id]')]
          .find(control => control.dataset.emailRetryId === listed.id && !control.disabled);
        if (retry) retry.focus();
        else dom.results.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    }
  }
  async function refresh({ focusButton = null, waitFor = null } = {}) {
    if (disposed || !active || !sessionIdentity.isCurrent(owner)) return false;
    window.clearTimeout(searchTimer);
    const focusedPager = focusButton || document.activeElement;
    const pager = [dom.prev, dom.next].includes(focusedPager) && document.activeElement === focusedPager ? focusedPager : null;
    let focusMoved = false;
    const moved = () => { focusMoved = true; };
    if (pager) dom.results.focus();
    const capturedEntry = entry, previousQuery = projection?.query;
    const target = clearProjection('Loading email history…');
    if (pager || target) document.addEventListener('focusin', moved, { signal: events.signal });
    const load = reads.begin('history'), capturedOwner = owner, captured = queryKey();
    const current = () => load.isCurrent() && !disposed && active && sessionIdentity.isCurrent(capturedOwner) && captured === queryKey();
    dom['history-status'].textContent = 'Loading email history…'; dom.results.setAttribute('aria-busy', 'true');
    invalidFilters = true;
    try {
      const query = new URLSearchParams({ scope: filters.scope, sort: filters.sort, page: String(page), pageSize: String(pageSize) });
      if (filters.search.length > 320) throw new Error('Search must contain at most 320 characters.');
      const search = filters.search.trim();
      for (const [key, value] of Object.entries({ status: filters.status, type: filters.type,
        reference: filters.reference, ...emailHistoryDateBounds(filters.from, filters.through, dom) })) if (value) query.set(key, value);
      invalidFilters = false;
      const read = search ? request(`/api/asap/staff/email-operations/search?${query}`, { method: 'POST', body: { search }, signal: load.signal })
        : request(`/api/asap/staff/email-operations?${query}`, { signal: load.signal });
      const [listed] = await Promise.allSettled([read, waitFor]);
      if (!current()) return false;
      if (listed.status === 'rejected') throw listed.reason;
      const data = readHistoryPage(listed.value, filters.scope, page, query, search);
      // Saved-email status can still render from its independent exact read.
      failure = retryVersionError(data);
      if (!failure) onRows(data.items);
      page = data.page;
      projection = { data, owner: capturedOwner, query: queryKey() };
      render();
      dom.count.textContent = `${data.count.toLocaleString()} matching ${data.count === 1 ? 'operation' : 'operations'}`;
      dom.page.textContent = data.count ? `Showing ${((page - 1) * pageSize + 1).toLocaleString()}–${Math.min(page * pageSize, data.count).toLocaleString()} of ${data.count.toLocaleString()} · Page ${page.toLocaleString()}` : '0 operations · Page 1';
      dom.prev.disabled = page <= 1; dom.next.disabled = page * pageSize >= data.count;
      scopeChoices(data.libraries || []);
      choices(dom.type, [{ value: '', label: 'All types' }, ...types], filters.type);
      dom['history-status'].textContent = failure?.message || (data.librariesTruncated ? 'Some library choices are omitted. An existing library link can still select its authorized scope.' : '');
      if (captured !== queryKey()) changed();
      return !failure;
    } catch (error) {
      if (current() && !isAbortError(error) && error.status !== 401) {
        if (!invalidFilters) failure = error;
        dom.results.replaceChildren(element('p', { className: 'operations-empty', text: 'Email history is unavailable.' }));
        dom['history-status'].textContent = error.message || 'Email history could not be loaded. Refresh operations to try again.';
        dom['history-status'].classList.add('error');
      }
      return false;
    } finally {
      document.removeEventListener('focusin', moved);
      // Accepted page clamping changes the route, while the same load still owns focus.
      if (load.isCurrent()) dom.results.removeAttribute('aria-busy');
      if ((pager || target) && !focusMoved && load.isCurrent() && active && isVisible() &&
          sessionIdentity.isCurrent(capturedOwner) && capturedEntry === entry && document.activeElement === dom.results) {
        if (pager && !pager.disabled) pager.focus();
        else if (target && !failure && previousQuery === captured && captured === projection?.query) restoreResult(target);
        else dom.results.scrollIntoView?.({ block: 'start', inline: 'nearest' });
      }
      reads.finish('history', load.token);
    }
  }
  const listen = (node, event, handler) => node.addEventListener(event, handler, { signal: events.signal });
  listen(dom['detail-close'], 'click', () => closeDetail());
  listen(dom.detail, 'cancel', event => { event.preventDefault(); closeDetail(); });
  function filterChanged(field) {
    if (dom[field].validity.badInput) { void refresh(); return; }
    filters[field] = dom[field].value; page = 1; window.clearTimeout(searchTimer);
    if (field === 'search' || field === 'scope') rememberSearch();
    clearProjection(); changed();
    if (field === 'search') searchTimer = window.setTimeout(() => void refresh(), 250);
    else void refresh();
  }
  for (const field of fields) {
    if (field === 'from' || field === 'through') listenHistoryDate(dom[field], () => filterChanged(field), events.signal);
    else listen(dom[field], field === 'search' ? 'input' : 'change', () => filterChanged(field));
  }
  listen(dom.filters, 'submit', event => { event.preventDefault(); void refresh(); });
  listen(dom.clear, 'click', () => { setRoute(); changed(); void refresh(); });
  listen(dom['reference-clear'], 'click', () => { filters.reference = ''; page = 1; clearProjection(); syncReference(); changed(); void refresh(); dom.search.focus(); });
  listen(dom.prev, 'click', () => { if (!dom.prev.disabled) { page--; changed(); void refresh({ focusButton: dom.prev }); } });
  listen(dom.next, 'click', () => { if (!dom.next.disabled) { page++; changed(); void refresh({ focusButton: dom.next }); } });
  return { route, setRoute, refresh, render, closeDetail, revision: () => revision, failure: () => failure, hasInvalidFilters: () => invalidFilters,
    visibleRow: id => projection?.data.items.find(row => row.id === id),
    isReviewCurrent(reviewedRevision) {
      return Boolean(projection) && !failure && reviewedRevision === revision && ['from', 'through'].every(field =>
        !dom[field].validity.badInput && dom[field].value === filters[field]);
    },
    setBlocked(value) { if (blocked !== value) { blocked = value; render(); } },
    setStaff, acceptPush,
    activate() { active = true; entry ??= currentEntry(); },
    deactivate() {
      active = false; window.clearTimeout(searchTimer); clearProjection();
      filters.search = dom.search.value = '';
    },
    resume() {
      // Only a retained entry can supply a search after leaving Operations.
      filters.search = dom.search.value = savedSearch();
      acceptPush();
    },
    invalidate: clearProjection,
    dispose() { disposed = true; active = false; setStaff(null); events.abort(); }
  };
}
