'use strict';

// Consent covers the original edits only. A fully reverted owner needs no
// protection. A protected newer staff edit interrupts the roster replacement.
function expectedRead({ action, edit, result }) {
  const accepted = result === 'ok' && edit !== 'new';
  return { accepted, partial: action !== 'refresh' && !accepted, dirty: !accepted && edit !== 'revert' };
}

// One representative per operation plus failed Discard. Keep the browser
// sample inside the deterministic matrix, using the same case descriptions.
function browserCases(seed = 588) {
  const sample = [
    ['discard', 'revert', 'ok'], ['discard', 'same', 'fail'],
    ['reload', 'new', 'ok'], ['refresh', 'same', 'incomplete']
  ].map(([action, edit, result]) => ({ action, edit, result, category: 'staff', moveFocus: true }));
  const first = seed % sample.length;
  return [...sample.slice(first), ...sample.slice(0, first)];
}

function readCases(seed = 588) {
  // Cross every action, pending edit and response. Vary independent context
  // with a seed. Use the Staff panel for pending staff edits and roster refresh.
  let state = seed;
  const coin = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) < 0x80000000;
  const sample = browserCases(seed);
  const cases = [];
  for (const action of ['discard', 'reload', 'refresh']) {
    for (const edit of ['same', 'new', 'revert']) {
      for (const result of ['ok', 'fail', 'incomplete']) {
        const chosen = sample.find(s => s.action === action && s.edit === edit && s.result === result);
        const category = edit === 'same' && action !== 'refresh' && coin() ? 'patron' : 'staff';
        const moveFocus = chosen?.moveFocus ?? coin();
        const scope = coin() ? '2' : 'system';
        // Keep the System / Patron failed-read cases below distinct.
        cases.push({ ...(chosen || { action, edit, result, category, moveFocus }),
          scope: category === 'patron' && result === 'fail' ? '2' : scope });
      }
    }
  }
  // Separate owner boundaries and fixed regressions, independent of seed.
  for (const action of ['discard', 'reload']) {
    cases.push({ action, edit: 'same', result: 'fail', category: 'patron', scope: 'system' });
  }
  for (const owner of ['add', 'peer', 'patron']) {
    cases.push({ action: 'refresh', edit: 'revert', result: 'ok', category: 'staff', scope: 'system', owner });
  }
  for (const result of ['ok', 'fail', 'incomplete']) {
    cases.push({ action: 'discard', edit: 'same', result, category: 'staff', scope: 'system', owner: 'clean' });
  }
  // Revert while the first endpoint is still pending, with a second authorized
  // edit in a different category. Both reads must still take effect.
  for (const action of ['discard', 'reload']) {
    cases.push({ action, edit: 'revert', result: 'ok', category: 'staff', scope: 'system', owner: 'early' });
  }
  for (const [action, consume] of [['discard', 'depart'], ['discard', 'revert'], ['reload'], ['refresh']]) {
    cases.push({ action, edit: 'same', result: 'ok', category: 'staff', scope: 'system', owner: 'later-patron', consume });
  }
  return cases;
}

function readModel(sequence) {
  const { action, edit, category, owner, moveFocus } = sequence;
  const global = action !== 'refresh';
  const patron = global || owner === 'patron';
  const { accepted, partial } = expectedRead(sequence);
  const dirty = !accepted && owner !== 'clean' && (edit !== 'revert' || owner === 'peer');
  const current = { patron: patron ? 'Patron edit' : 'Saved login note', version: 'settings-v1',
    account: 'Account 30 v1', rowVersion: 'v1', category };
  const configuration = global ? { ...current, patron: 'Fresh note', version: 'settings-v2' } : current;
  const changedCategory = owner === 'later-patron';
  const footer = dirty || (!global && patron) || changedCategory;
  return {
    pending: { ...current, read: global ? 'configuration' : 'roster' },
    roster: { ...configuration, read: 'roster', footer: action === 'discard' || owner === 'peer' || footer || edit !== 'revert' },
    settled: {
      ...configuration, read: null, partial, footer, dirty, accepted,
      ...(changedCategory ? { category: 'patron', patron: 'Newer Patron edit' } : {}),
      account: accepted ? 'Account 30 v2' : current.account, rowVersion: accepted ? 'v2' : current.rowVersion,
      focus: changedCategory ? '#patron-login-note' : moveFocus ? '#settings-nav-' + category : edit !== 'same' ? 'field' :
        action === 'discard' && !footer ? '#settings-refresh' : null
    }
  };
}

// Continue Discard at both roster boundaries. Rejection leaves Cancel
// available. Recovery can finish immediately or require another read.
function compositionCases() {
  const cases = [];
  for (const boundary of ['pending', 'partial']) {
    const start = { boundary, partial: boundary === 'partial' };
    cases.push({ ...start, outcome: 'rejected', retained: true, verification: [], verifiedVersion: 'v1' });
    for (const verification of [['ok'], ['fail', 'incomplete', 'ok']]) {
      cases.push({ ...start, outcome: 'committed', retained: false, verification, verifiedVersion: 'v2' });
      cases.push({ ...start, outcome: 'uncertain', retained: true, verification, verifiedVersion: 'v1' });
    }
  }
  return cases;
}

// Explicit Cancel ends consent even if the next draft looks identical.
function replacementCases() {
  return [
    ['reload', 'configuration', 'role'], ['discard', 'configuration', 'name'],
    ['reload', 'roster', 'reopen'], ['discard', 'roster', 'role'],
    ['refresh', 'roster', 'name'], ['refresh', 'roster', 'different'],
    ['refresh', 'roster', 'add'], ['refresh', 'roster', 'cancel only']
  ].map(([action, phase, field]) => ({ action, phase, field, replaced: field !== 'cancel only' }));
}

// The first roster can consume consent while a second configuration read
// is outstanding. Only a new approval covers a subsequent edit.
function overlapCases() {
  return [
    ['refresh', 'reload', 'same'], ['refresh', 'discard', 'reorder'],
    ['reload', 'reload', 'role'], ['reload', 'discard', 'different'],
    ['refresh', 'reload', 'add'], ['refresh', 'discard', 'clean'],
    ['refresh', 'reload', 'approve'], ['refresh', 'discard', 'decline'],
    ['reload', 'refresh', 'superseded'], ['refresh', 'reload', 'failed'],
    ['refresh', 'discard', 'incomplete']
  ].map(([first, second, edit]) => ({
    first, second, edit,
    retained: !['clean', 'approve', 'failed', 'incomplete'].includes(edit),
    consumed: !['superseded', 'failed', 'incomplete'].includes(edit)
  }));
}

function removedCases() {
  return [
    { action: 'Deactivate', method: 'DELETE', suffix: '', active: true },
    { action: 'Reactivate', method: 'POST', suffix: '/reactivate', active: false },
    { action: 'Save changes', method: 'PUT', suffix: '', active: true }
  ];
}

function footerCases() {
  // Focus moves to Discard after the configuration endpoint has finished.
  return [
    ['reload', 'fail', 'settings-discard'], ['refresh', 'incomplete', 'settings-discard'],
    ['refresh', 'ok', 'settings-refresh'], ['reload', 'ok', 'settings-refresh']
  ];
}

function conflictCases() {
  return [
    ['reload', 'pending', 'fail', 'after'], ['discard', 'pending', 'incomplete', 'before'],
    ['discard', 'partial', 'fail'], ['reload', 'pending', 'ok', 'after'],
    ['discard', 'pending', 'fail', 'after', 'peer']
  ].map(([action, boundary, result, obsolete, editor]) => ({
    action, boundary, result, obsolete, peer: editor === 'peer', unresolved: result !== 'ok'
  }));
}

function reviewCases() {
  // Only a complete, current read can release a mutation obligation.
  const cases = [];
  for (const outcome of ['committed', 'uncertain']) {
    for (const version of ['v1', 'v2']) {
      cases.push({ outcome, version, conflict: version !== 'v1',
        review: [
          { result: 'fail', lock: outcome, feedback: /Roster unavailable/i },
          { result: 'incomplete', lock: outcome, feedback: /incomplete/i },
          { result: 'absent', lock: null, feedback: /no longer in the current roster/i }
        ] });
    }
  }
  return cases;
}

function feedbackCases() {
  return ['31', 'Add staff'].flatMap(editor => ['validation', 'rejection'].map(first => ({
    editor, first, correction: editor === '31' ? '31@example.org' : 'Add staff', rejection: '30@example.org'
  })));
}

function contextCases() {
  return ['scope', 'reentry'].flatMap(change => ['late success', 'late failure'].map(late => ({
    change, late, scope: change === 'scope' ? '2' : 'system', version: 'v3'
  })));
}

module.exports = { browserCases, expectedRead, readCases, readModel, compositionCases, replacementCases,
  overlapCases, removedCases, footerCases, conflictCases, reviewCases, feedbackCases, contextCases };
