import { validRequestId } from './recent-requests.js';
import { element, text, dateTime } from './ui.js';

function orderedEntries(activity) {
  const eventId = value => validRequestId(value) ? BigInt(value)
    : Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  const sourceOf = item => typeof item?.source === 'string' && item.source ? item.source : 'request_event';
  const displayId = item => typeof item?.id === 'string' ? item.id
    : Number.isSafeInteger(item?.id) ? String(item.id) : '';
  const ordinal = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const ordered = activity.map((value, index) => {
    const item = value && typeof value === 'object' ? value : {};
    const created = typeof item.created === 'string' ? item.created : '';
    const timestamp = Number.isFinite(Date.parse(created)) ? Date.parse(created) : -Infinity;
    // SQL timestamps retain seven fractional digits; Date.parse keeps only
    // milliseconds. Compare the remaining ticks before treating times as tied.
    const fraction = created.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] || '';
    return { item, index, source: sourceOf(item), identity: `${sourceOf(item)}:${displayId(item)}`,
      timestamp, ticks: fraction.padEnd(7, '0').slice(3, 7), id: eventId(item.id), rawId: displayId(item) };
  });
  ordered.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
    if (a.timestamp !== -Infinity && a.ticks !== b.ticks) return a.ticks > b.ticks ? -1 : 1;
    const sourceOrder = ordinal(a.source, b.source);
    if (sourceOrder) return sourceOrder;
    if (a.id !== null && b.id !== null && a.id !== b.id) return a.id > b.id ? -1 : 1;
    if ((a.id === null) !== (b.id === null)) return a.id === null ? 1 : -1;
    if (a.id === null && b.id === null) {
      const rawIdOrder = ordinal(a.rawId, b.rawId);
      if (rawIdOrder) return rawIdOrder;
    }
    // Original indices make unknown or duplicate DTO identities a total,
    // stable order without mutating the frozen API array.
    return a.index - b.index;
  });
  return ordered;
}

function byKey(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function operation(history) {
  // Delivery event IDs follow processing order even if the clock moved back.
  // A synthetic summary uses the outbox ID and never supersedes an event.
  history.sort((a, b) => a.source !== b.source ? (a.source === 'email_summary' ? -1 : 1)
    : a.id === b.id ? a.index - b.index : a.id < b.id ? -1 : 1);
  const current = history.at(-1).item.email || {};
  return { current, history, failed: ['failed_no_send', 'recorded_failed'].includes(current.outcome) };
}

function groupActivity(ordered, library) {
  const mail = [], actions = [], groups = [], submissions = new Set(), decisions = new Map();
  for (const entry of ordered) {
    if (entry.source === 'email_event' || entry.source === 'email_summary') mail.push(entry);
    else if (entry.source === 'request_event' && validRequestId(entry.item.actionReference)) actions.push(entry);
    else groups.push({ events: [entry], operations: [] });
  }
  for (const [reference, events] of byKey(actions, e => e.item.actionReference)) {
    const root = events.find(e => e.item.id === reference);
    const other = events.find(e => e !== root);
    if (root?.item.eventType === 'created' && (events.length === 1 || events.length === 2 &&
        ['claim_auto_assigned', 'claim_auto_skipped'].includes(other.item.eventType))) {
      submissions.add(reference);
      groups.push({ events, operations: [], submission: root, claim: other });
    } else if (root?.item.eventType === 'status_changed' && root.item.action === 'reject' && events.length === 2 &&
        ['rejection_template_selected', 'rejection_template_default'].includes(other.item.eventType)) {
      const decision = { events, operations: [], decision: root, template: other };
      decisions.set(reference, decision);
      groups.push(decision);
    } else {
      for (const entry of events) groups.push({ events: [entry], operations: [] });
    }
  }

  // This array belongs to one authorized request. Operations scope grants navigation only.
  const batches = new Map();
  for (const [reference, history] of byKey(mail, entry => {
    const email = entry.item.email;
    return library && validRequestId(email?.operationReference) && entry.id !== null &&
      (email.operationsScope == null || email.operationsScope === library) &&
      (entry.source !== 'email_summary' || entry.item.id === email.operationReference)
      ? email.operationReference : entry;
  })) {
    const { email, actionReference } = history[0].item;
    const consistent = history.every(({ item }) => item.email?.messageKind === email?.messageKind &&
      item.email?.operationsScope === email?.operationsScope && item.email?.intendedRecipient === email?.intendedRecipient &&
      item.actionReference === actionReference);
    if (!consistent || typeof reference !== 'string') {
      for (const entry of history) groups.push({ events: [], operations: [operation([entry])], unidentified: true });
      continue;
    }
    const op = operation(history);
    if (email?.messageKind === 'new_patron_request' && submissions.has(actionReference)) {
      if (!batches.has(actionReference)) batches.set(actionReference, { events: [], operations: [] });
      batches.get(actionReference).operations.push(op);
    } else if (email?.messageKind === 'rejection' && decisions.has(actionReference)) {
      decisions.get(actionReference).operations.push(op);
    } else groups.push({ events: [], operations: [op] });
  }
  groups.push(...batches.values());
  for (const decision of decisions.values()) {
    if (decision.operations.length > 1) {
      for (const op of decision.operations) groups.push({ events: [], operations: [op] });
      decision.operations = [];
    }
  }

  // Visit each group's newest member once, using the full SQL timestamp and existing stable ties.
  const owner = new Map();
  for (const group of groups) {
    group.members = group.events.concat(group.operations.flatMap(op => op.history));
    for (const entry of group.members) owner.set(entry, group);
  }
  const result = [];
  for (const entry of ordered) {
    const group = owner.get(entry);
    if (!group.latest) {
      group.latest = entry;
      result.push(group);
    }
    group.earliest = entry;
  }
  return result;
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function updateCount(members) {
  const summaries = members.filter(e => e.source === 'email_summary').length;
  return [members.length > summaries && count(members.length - summaries, 'update'),
    summaries && (summaries === 1 ? '1 recorded summary' : `${summaries} recorded summaries`)].filter(Boolean).join(' · ');
}

function outcomeText(email) {
  switch (email.outcome) {
    case 'provider_accepted': return email.deliveryMode === 'postmark'
      ? 'accepted by Postmark, delivery unconfirmed' : 'accepted by provider, delivery unconfirmed';
    case 'delivered': return 'delivered';
    case 'failed_no_send': case 'recorded_failed': return 'failed';
    case 'queued': case 'claimed': case 'recorded_pending': return 'pending';
    case 'retry_queued': return 'retry queued';
    case 'suppressed': case 'recorded_suppressed': return 'suppressed, no email sent';
    case 'captured': return 'captured to file, no live email sent';
    case 'non_delivery': return 'non-delivery, no live email sent';
    case 'recorded_sent':
      if (email.deliveryMode === 'file') return 'captured to file, no live email sent';
      if (['postmark_sandbox', 'non_delivery'].includes(email.deliveryMode)) return 'non-delivery, no live email sent';
      return 'recorded sent, delivery unconfirmed';
    default: return text(email.outcomeLabel, 'Outcome not recorded');
  }
}

function outcomes(operations) {
  const results = byKey(operations, op => outcomeText(op.current));
  if (results.size === 1) return `${operations.length} of ${operations.length} ${results.keys().next().value}`;
  // Count only the current states. Display common totals together even when deliveries interleave.
  const counts = [];
  for (const label of ['accepted by Postmark, delivery unconfirmed', 'delivered', 'pending', 'failed']) {
    if (results.has(label)) counts.push(`${results.get(label).length} ${label}`);
    results.delete(label);
  }
  return [...counts, ...[...results].map(([description, matches]) => `${matches.length} ${description}`)].join(' · ');
}

function recordedTime(entry) {
  return Number.isFinite(entry.timestamp) ? element('time', { datetime: entry.item.created, text: dateTime(entry.item.created) })
    : element('span', { text: 'Time not recorded' });
}

function requestEvent({ item, source, identity, rawId }) {
  const type = ({ silentClose: 'Request closed silently', reopen: 'Request reopened', reject: 'Request rejected and closed' })[item.action] ||
    text(item.eventType, 'Event').replaceAll('_', ' ');
  const actor = item.actorName || (item.actorType === 'system' ? 'System' : item.actorType === 'patron' ? 'Patron' : 'Actor not recorded');
  return element('li', { 'data-source': source, 'data-activity-id': identity, 'data-event-id': rawId }, [
    element('strong', { text: type }), element('span', { text: item.message ? ` ${item.message}` : '' }),
    element('small', { text: `${actor} · ${dateTime(item.created)}` })
  ]);
}

const timestampLabels = { transition: 'Recorded', created: 'Created', last_attempt: 'Last attempt',
  sent: 'Sent', suppressed: 'Suppressed', recorded: 'Recorded' };
const deliveryModeLabels = { file: 'File capture; no live email sent', postmark: 'Postmark',
  postmark_sandbox: 'Postmark sandbox', non_delivery: 'Non-delivery transport; no live email sent', unknown: 'Delivery mode unknown' };

function emailEvent({ item, source, identity, rawId }) {
  const email = item.email && typeof item.email === 'object' ? item.email : {};
  const itemType = text(email.messageType, 'Email type not recorded');
  const outcome = text(email.outcomeLabel, 'Outcome not recorded');
  const timestampKind = typeof email.timestampKind === 'string' ? email.timestampKind : '';
  const timestampLabel = timestampLabels[timestampKind] || 'Recorded time (meaning unavailable)';
  const timestampValid = typeof item.created === 'string' && Number.isFinite(Date.parse(item.created));
  const timeValue = timestampValid ? dateTime(item.created) : 'Time not recorded';
  const deliveryMode = deliveryModeLabels[email.deliveryMode] || 'Delivery mode unknown';
  const row = element('li', { className: 'request-activity-email', 'data-source': source,
    'data-activity-id': identity, 'data-event-id': rawId }, [
    element('strong', { text: itemType }),
    element('span', { className: 'request-email-outcome', text: outcome })
  ]);
  const fields = element('dl', { className: 'request-email-fields' });
  const addEmailField = (label, value) => fields.append(element('div', {}, [
    element('dt', { text: label }), element('dd', { text: value })
  ]));
  addEmailField('Intended recipient', text(email.intendedRecipient, 'Recipient not recorded'));
  addEmailField('Delivery mode', deliveryMode);
  if (email.reason !== null && email.reason !== undefined && String(email.reason).trim()) {
    addEmailField('Recorded reason', String(email.reason));
  } else if (['suppressed', 'failed_no_send', 'ambiguous', 'lease_expired_ambiguous',
    'recorded_failed', 'recorded_suppressed'].includes(email.outcome)) {
    addEmailField('Recorded reason', 'Reason not recorded');
  }
  row.append(fields);
  row.append(element('small', { className: 'request-email-recorded-time' }, [
    element('span', { text: `${timestampLabel}: ` }),
    timestampValid ? element('time', { datetime: item.created, text: timeValue }) : element('span', { text: timeValue })
  ]));
  if (email.isRecordedSummary === true) {
    row.append(element('p', { className: 'request-email-history-note',
      text: 'Recorded summary; earlier email activity may be incomplete.' }));
  }
  return row;
}

function operationRow({ current, history, failed }, navigation, library) {
  const reference = typeof current.operationReference === 'string' ? current.operationReference : '';
  const row = element('details', { className: 'request-email-operation', 'data-operation-reference': reference }, [
    element('summary', {}, [
      element('strong', { text: text(current.intendedRecipient, 'Recipient not recorded') }),
      element('span', { className: 'request-email-reference' }, reference
        ? ['Email operations reference: ', element('code', { text: reference })] : 'Email operations reference not recorded.'),
      element('span', { className: failed ? 'activity-failed' : null, text: outcomeText(current) }),
      element('small', { text: updateCount(history) })
    ])
  ]);
  if (typeof navigation.onOpenEmailOperation === 'function' && validRequestId(reference) && library &&
      current.operationsScope === library && (navigation.actorRole === 'super_admin' ||
        navigation.actorRole === 'admin' && String(navigation.actorOrganizationId) === library)) {
    row.append(element('button', { type: 'button', className: 'secondary-button request-email-reference-link',
      'aria-label': `Open email operation ${reference}`, onclick: () => { void navigation.onOpenEmailOperation(current); }
    }, 'View in Email operations'));
  }
  row.append(element('ol', {}, history.map(emailEvent)));
  return row;
}

function groupRow(group, navigation, library) {
  const { events, operations, members, submission, claim, decision, template, earliest, latest } = group;
  if (!submission && !decision && !operations.length) return requestEvent(events[0]);

  const first = operations[0]?.current;
  let title = first?.messageKind === 'new_patron_request' ? 'New request notifications'
    : text(first?.messageType, 'Email type not recorded');
  const description = [];
  if (submission) {
    title = 'Suggestion submitted';
    description.push(submission.item.actorType === 'patron' ? 'By patron'
      : `By ${text(submission.item.actorName, 'staff')} on behalf of patron`);
    description.push(claim ? text(claim.item.message,
      claim.item.eventType === 'claim_auto_assigned' ? 'Auto-assigned' : 'Auto-assignment skipped')
      : 'No linked automatic assignment');
  } else if (decision) {
    title = 'Request rejected and closed';
    description.push(text(template.item.message, 'Reason not recorded'), text(decision.item.actorName, 'Actor not recorded'));
    if (!operations.length) description.push('No linked email recorded');
  }
  if (operations.length) description.push(group.unidentified ? 'Recipient count unknown' : count(operations.length, 'recipient'));
  const original = submission || decision || earliest;
  const summary = element('summary', {}, [
    element('strong', { text: title }),
    element('span', { text: description.join(' · ') }),
    element('small', {}, [
      !submission && !decision && original.item.created !== latest.item.created ? 'First record ' : '',
      recordedTime(original), original.item.created !== latest.item.created ? [' · Latest update ', recordedTime(latest)] : [],
      ' · ', updateCount(members)
    ].flat())
  ]);
  if (operations.length) {
    summary.append(element('span', { className: operations.some(op => op.failed) ? 'activity-failed' : 'activity-outcomes',
      text: group.unidentified ? outcomeText(first) : (decision ? 'Patron rejection email · ' : '') + outcomes(operations) }));
  }
  const body = element('details', { className: 'request-activity-group' }, summary);
  if (events.length) body.append(element('ol', {}, events.map(requestEvent)));
  // Failed operations go first without changing the order of anyone's processing history.
  operations.sort((a, b) => Number(b.failed) - Number(a.failed));
  for (const op of operations) body.append(operationRow(op, navigation, library));
  return element('li', {}, body);
}

export function renderActivity(activity, navigation) {
  const section = element('section', { className: 'request-activity', 'aria-label': 'Request activity' });
  section.append(element('h3', { text: 'Activity' }));
  if (!Array.isArray(activity) || activity.length === 0) {
    section.append(element('p', { text: 'No recorded activity.' }));
    return section;
  }
  const id = navigation.libraryOrgId;
  const library = Number.isInteger(id) && id > 1 && id <= 2147483647 ? String(id) : null;
  const ordered = orderedEntries(activity);
  const groups = groupActivity(ordered, library);
  section.append(element('p', { className: 'request-activity-count',
    text: `${groups.length} ${groups.length === 1 ? 'entry' : 'entries'} · ${updateCount(ordered)}` }),
    element('ol', {}, groups.map(group => groupRow(group, navigation, library))));
  section.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const open = event.target.closest('details[open]');
    if (!open && !event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    if (open && !event.repeat) {
      open.open = false;
      open.querySelector('summary').focus();
    }
  });
  return section;
}
