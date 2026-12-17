'use strict';

// Configuration, catalog and any required roster have one acceptance point.
function expectedRead({ result }) {
  return { accepted: result === 'ok', dirty: result !== 'ok' };
}

function browserCases(seed = 588) {
  const sample = [
    ['discard', 'ok'], ['discard', 'fail'], ['reload', 'cancel'], ['refresh', 'incomplete']
  ].map(([action, result]) => ({ action, result, category: 'staff', moveFocus: true }));
  const first = seed % sample.length;
  return [...sample.slice(first), ...sample.slice(0, first)];
}

function readCases(seed = 588) {
  const cases = browserCases(seed);
  for (const action of ['discard', 'reload', 'refresh']) {
    const results = ['ok', 'fail', 'incomplete', 'cancel'];
    if (action !== 'refresh') results.push('configuration', 'catalog', 'cancel configuration', 'cancel catalog');
    for (const result of results) {
      const category = action !== 'refresh' && ['fail', 'incomplete'].includes(result) ? 'patron' : 'staff';
      cases.push({ action, result, category, scope: action === 'refresh' && result === 'ok' ? 'system' : '2' });
    }
  }
  return cases;
}

function readModel(sequence) {
  const { action, result } = sequence;
  const global = action !== 'refresh';
  const { accepted } = expectedRead(sequence);
  const configuration = global && accepted;
  return {
    global, accepted, roster: ['ok', 'fail', 'incomplete', 'cancel'].includes(result),
    version: configuration ? 'settings-v2' : 'settings-v1',
    note: configuration ? 'Fresh note' : 'Patron edit',
    name: accepted ? 'Account 30 v2' : 'Draft'
  };
}

// Only an explicit interruption or failed read permits another operation.
function compositionCases() {
  const cases = [];
  for (const boundary of ['canceled', 'failed']) {
    const start = { boundary, failedRead: boundary === 'failed' };
    cases.push({ ...start, outcome: 'rejected', retained: true, verification: [], verifiedVersion: 'v1' });
    for (const verification of [['ok'], ['fail', 'incomplete', 'ok']]) {
      cases.push({ ...start, outcome: 'committed', retained: false, verification, verifiedVersion: 'v2' });
      cases.push({ ...start, outcome: 'uncertain', retained: true, verification, verifiedVersion: 'v1' });
    }
  }
  return cases;
}

function removedCases() {
  return [
    { action: 'Deactivate', method: 'DELETE', suffix: '', active: true },
    { action: 'Reactivate', method: 'POST', suffix: '/reactivate', active: false },
    { action: 'Save changes', method: 'PUT', suffix: '', active: true }
  ];
}

function conflictCases() {
  return [
    ['reload', 'pending', 'fail', 'after'], ['discard', 'pending', 'incomplete', 'before'],
    ['discard', 'failed', 'fail'], ['reload', 'pending', 'ok', 'after'],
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

module.exports = { browserCases, expectedRead, readCases, readModel, compositionCases,
  removedCases, conflictCases, reviewCases, feedbackCases, contextCases };
