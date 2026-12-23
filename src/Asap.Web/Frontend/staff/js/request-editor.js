import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { applyPolarisResultToControls, renderResearchLinks, selectedStaffBibId, positivePolarisId } from './research.js';
import { customFieldValue, sameCustomFieldValue, renderCustomFieldEditor, collectCustomFields } from './custom-fields.js';
import { element, icon, commandButton, labeledInput, selectWithHistorical } from './ui.js';

export function createRequestEditor({ context, configuration, polarisLookup, announce, footerRoot = null, closeDetail = () => {}, onDirtyChange = () => {}, onResearchConfiguration = () => {}, verified = null, retained = null, request: send = authorizedJson }) {
  const { request, actor, root, scope: interactionScope, isCurrent, isPending, admit, confirm: confirmChanges, mutate } = context;
  const reads = createLatestLoad();
  let editControls = null, editorDirty = false, editorDraft = null, verifiedBib = verified, research = null, lookupContext = null;
  let formEvents = null, linkNeedsReload = false;
  let refreshRequiredMessage = null, saveControl = null, revertControl = null, saveStateControl = null;
  let beginBibLink = () => {}, cancelBibLink = () => false, captureDraft = () => null, showBibLinkError = () => {}, needsBibLinkReload = () => false;
  const isAutomaticHoldDraftChanged = () => Boolean(editControls?.autohold?.checked) !== Boolean(request.autohold);
  // Single-line inputs strip CR and LF. Returning to the original display
  // restores the accepted text, including line breaks the control cannot show.
  const singleLine = key => ['title', 'author', 'identifier'].includes(key);
  // Match String.Trim on the server. JS trim() removes accepted U+FEFF and misses U+0085.
  const trimText = value => (value ?? '').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  function effectiveText(key) {
    const displayed = editControls[key].value;
    return displayed === editControls.baseline[key] ? request[key] ?? '' : displayed;
  }

  function isVerifiedDraft(request) {
    return verifiedBib?.requestId === String(request.id) &&
      verifiedBib.version === request.version &&
      verifiedBib.identifier === trimText(effectiveText('identifier')) &&
      positivePolarisId(editControls?.bib.value) === verifiedBib.bibId;
  }

  function hasAuthoritativeBib(request) {
    return request.bibidStaffVerified === true && positivePolarisId(request.bibid) !== null &&
      isCurrent() &&
      positivePolarisId(editControls?.bib.value) === request.bibid &&
      trimText(effectiveText('identifier')) === trimText(request.identifier);
  }

  function updateResearchLinks() {
    if (!isCurrent()) return;
    const container = root.querySelector('.request-research-links');
    if (!container || !request || !editControls) return;
    renderEditorLinks(container);
  }

  function renderEditorLinks(container) {
    renderResearchLinks(container, request, research, {
      title: effectiveText('title'),
      author: effectiveText('author'),
      identifier: effectiveText('identifier'),
      bibId: editControls.bib.value,
      verifiedBibId: isVerifiedDraft(request) ? verifiedBib.bibId : null
    });
  }

  async function loadResearchConfiguration(request) {
    const load = reads.begin('research-configuration');
    try {
      const data = await send(
        `/api/asap/staff/research-configuration?requestId=${encodeURIComponent(request.id)}`,
        { signal: load.signal });
      if (!load.isCurrent() || !isCurrent()) return;
      research = data;
      onResearchConfiguration(data);
      updateResearchLinks();
    } catch (error) {
      if (isAbortError(error) || error.status === 401) return;
    } finally {
      reads.finish('research-configuration', load.token);
    }
  }

  function buildEditForm(request, configuration) {
    if (request.customFieldsValid === false) {
      return element('p', {
        className: 'blocked-callout wide',
        tabindex: '-1',
        role: 'alert',
        text: 'Saved custom-field history is invalid. Request edits are blocked to protect the stored values; contact an administrator.'
      });
    }

    const form = element('form', { className: 'edit-form', id: `request-edit-${request.id}` });
    formEvents?.abort();
    const events = new window.AbortController(); formEvents = events;
    const listen = (node, name, listener) => node.addEventListener(name, event => {
      if (!events.signal.aborted && isCurrent() && form.isConnected) void listener(event);
    }, { signal: events.signal });
    const draft = interactionScope.register({ root: form, kind: 'editor', isDirty: () => editorDirty });
    editorDraft = draft;
    editorDirty = false;
    const title = element('input', { value: request.title, required: 'required', maxlength: '500' });
    const author = element('input', { value: request.author || '', maxlength: '500' });
    const identifier = element('input', {
      value: request.identifier || '',
      maxlength: '100',
      disabled: !request.capabilities.canEditIdentifier
    });
    const bib = element('input', {
      id: `request-${request.id}-bib-id`,
      value: request.bibid || '',
      inputmode: 'numeric',
      pattern: '[0-9]*',
      maxlength: '100',
      disabled: !request.capabilities.canChangeBib
    });
    function identifierField(label, input, helpText = '') {
      const field = labeledInput(label, input);
      const descriptions = [], help = [];
      if (input.disabled) {
        const hint = element('small', { id: `request-${request.id}-${label === 'Identifier' ? 'identifier' : 'bib'}-locked`,
          className: 'field-lock', tabindex: '-1', 'aria-label': `${label} is locked`, text: 'Locked' });
        field.firstElementChild.id = `${hint.id}-label`;
        input.setAttribute('aria-labelledby', field.firstElementChild.id);
        descriptions.push(hint.id);
        help.push(hint);
      }
      if (helpText) {
        if (!input.disabled) {
          field.firstElementChild.id = `request-${request.id}-bib-label`;
          input.setAttribute('aria-labelledby', field.firstElementChild.id);
        }
        const hint = element('small', { id: `request-${request.id}-bib-required`,
          className: 'field-help request-bib-prerequisite-help', text: helpText });
        descriptions.push(hint.id);
        help.push(hint);
      }
      if (help.length) field.append(...help);
      if (descriptions.length) input.setAttribute('aria-describedby', descriptions.join(' '));
      return field;
    }
    editControls = { title, author, identifier, bib };
    const linkPanel = element('section', { className: 'bib-link-panel blocked-callout', hidden: true,
      'aria-labelledby': `request-${request.id}-bib-link-heading` });
    const linkHelp = element('p', { id: `request-${request.id}-bib-link-help`,
      text: 'Search Polaris and use the matching verified BIB in this form. The final action saves only the BIB association and Already own decision. Other request edits remain unsaved.' });
    const linkStatus = element('p', { id: `request-${request.id}-bib-link-status`, role: 'status', 'aria-live': 'polite' });
    const linkHoldWarning = element('p', { role: 'alert', hidden: true, text: 'Save the automatic-hold change before continuing.' });
    let linking = false, linkReturnFocus = null;
    needsBibLinkReload = () => linkNeedsReload;
    const completeLink = commandButton(linkNeedsReload ? 'Reload current request'
      : request.autohold ? 'Save Bib ID and move to Pending hold' : 'Save Bib ID and close without hold', 'check', async () => {
      if (!linking || !isCurrent() || isPending()) return;
      if (linkNeedsReload) {
        completeLink.disabled = true;
        const refreshed = await context.reloadBibLink(captureDraft());
        if (!refreshed && isCurrent()) {
          completeLink.disabled = false;
          showBibLinkError('Current request details could not be loaded. Reload before retrying the action.', true);
          completeLink.focus();
        }
        return;
      }
      if (isAutomaticHoldDraftChanged()) {
        updatePreview();
        return;
      }
      if (!admit({ consumes: draft })) {
        showBibLinkError('Finish or cancel the other request action before saving this BIB.');
        return;
      }
      const bibId = positivePolarisId(bib.value);
      if (!bibId || !isVerifiedDraft(request)) {
        showBibLinkError(bibId ? 'Search Polaris and use the matching result to verify this BIB before continuing.'
          : 'Enter a positive Polaris BIB ID up to 2147483647, then verify it with Search Polaris.');
        (bibId ? searchButton : bib).focus();
        return;
      }
      const outcome = await context.completeBibLink(bibId, draft);
      if (isCurrent() && linkPanel.isConnected && outcome?.message) {
        showBibLinkError(outcome.message, outcome.outcome === 'uncertain');
        completeLink.focus();
      }
    }, 'primary-button');
    completeLink.setAttribute('aria-describedby', linkStatus.id);
    const cancelLink = commandButton('Cancel linking', 'times', () => cancelBibLink());
    linkPanel.append(element('h3', { id: `request-${request.id}-bib-link-heading`, text: 'Link a catalog record to continue' }),
      linkHelp, element('p', { text: request.autohold ? 'Saving the verified BIB moves this request to Pending hold.'
        : 'Automatic hold placement is off. Saving the verified BIB closes this request without placing a hold.' }),
      linkStatus, linkHoldWarning, element('div', { className: 'form-actions' }, [completeLink, cancelLink]));
    showBibLinkError = (message, needsReload = false) => {
      if (!isCurrent()) return;
      linkStatus.textContent = message;
      linkStatus.setAttribute('role', 'alert');
      // Local lookup/validation feedback cannot resolve an uncertain action.
      // Only a new authoritative request editor releases the recovery gate.
      linkNeedsReload ||= needsReload;
      if (linkNeedsReload) completeLink.textContent = 'Reload current request';
    };
    const selectedContext = element('p', { className: 'polaris-selection-context wide', role: 'status' });
    const searchButton = commandButton('Search Polaris catalog', 'search', () => {
      if (!form.isConnected || !isCurrent() || isPending()) return;
      lookupContext = {
        requestId: String(request.id),
        libraryOrgId: request.libraryOrgId,
        isCurrent: () => isCurrent() && form.isConnected,
        returnFocus: searchButton,
        editorFocus: bib,
        canApply: row => !bib.disabled || row.bibId === positivePolarisId(bib.value),
        mode: 'title',
        query: title.value.trim(),
        title: title.value.trim(),
        sourceAuthor: author.value.trim(),
        onError: message => { if (linking && isCurrent()) showBibLinkError(message); },
        apply: (selected, verifiedDetail) => {
          if (!isCurrent() || !form.isConnected || isPending()) return;
          // Linking owns only the BIB; retain the staff member's title draft too.
          if (linking) bib.value = String(selected.bibId);
          else applyPolarisResultToControls(selected, { bib, title, author, identifier });
          verifiedBib = {
            requestId: String(request.id),
            version: request.version,
            identifier: trimText(effectiveText('identifier')),
            bibId: selected.bibId,
            detail: verifiedDetail
          };
          editorDirty = true;
          interactionScope.touch();
          updateResearchLinks();
          showSelectedContext();
          updatePreview();
          if (linking) {
            linkStatus.setAttribute('role', 'status');
            linkStatus.textContent = linkNeedsReload
              ? `BIB ${selected.bibId} is verified. Reload the current request before making another change.`
              : `BIB ${selected.bibId} is verified.`;
          }
        }
      };
      if (isCurrent()) polarisLookup.open(lookupContext);
    });
    beginBibLink = (returnFocus = null, message = '', openSearch = false) => {
      if (!form.isConnected || !isCurrent() || isPending() || !request.capabilities?.canChangeBib ||
          !request.capabilities?.allowedActions?.includes('alreadyOwn') || !linking && context.hasInlineAction() ||
          !linkNeedsReload && !admit({ consumes: draft })) return;
      context.showDetails?.();
      linking = true;
      linkReturnFocus = returnFocus || [...root.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own');
      linkPanel.hidden = false;
      context.beginInlineAction(linkPanel, () => cancelBibLink());
      bib.setAttribute('aria-describedby', `${linkHelp.id} ${linkStatus.id}`);
      if (message) showBibLinkError(message);
      else if (linkNeedsReload) showBibLinkError('Reload the current request before making another change.');
      const focus = linkNeedsReload ? completeLink : searchButton;
      focus.scrollIntoView?.({ block: 'nearest' });
      focus.focus();
      if (openSearch && !linkNeedsReload) searchButton.click();
    };
    cancelBibLink = () => {
      if (!linking || isPending()) return false;
      if (lookupContext) polarisLookup.close(lookupContext);
      linking = false;
      linkPanel.hidden = true;
      context.endInlineAction(linkPanel);
      bib.removeAttribute('aria-describedby');
      if (linkReturnFocus?.isConnected) linkReturnFocus.focus();
      announce('Catalog linking canceled. Request edits remain unsaved.');
      return true;
    };
    function showSelectedContext() {
      const detail = verifiedBib?.detail;
      if (!detail || !isVerifiedDraft(request)) {
        selectedContext.textContent = '';
        return;
      }
      const holdings = detail.holdingsSummary;
      selectedContext.textContent = [
        `Polaris BIB ${detail.bibId} verified for this request.`,
        detail.publication ? `Polaris publication: ${detail.publication}.` : '',
        detail.format ? `Polaris format: ${detail.format}.` : '',
        holdings ? `${holdings.myLibraryCount} item(s) at this library, ${holdings.otherLibraryCount} elsewhere; ${holdings.isHoldable ? 'holdable' : 'not holdable'}.` :
          detail.holdingsUnavailable ? 'Holdings are temporarily unavailable.' : '',
        detail.patronHasHold === true ? 'This patron already has a hold for this BIB.' :
          detail.patronHasHold === false ? 'No existing patron hold was found for this BIB.' : ''
      ].filter(Boolean).join(' ');
    }
    listen(bib, 'input', () => {
      verifiedBib = null;
      if (lookupContext) polarisLookup.invalidate(lookupContext);
      showSelectedContext();
      if (linking && !linkNeedsReload) {
        linkStatus.setAttribute('role', 'status');
        linkStatus.textContent = 'The BIB changed. Search Polaris to verify it before continuing.';
      }
      updateResearchLinks();
    });
    listen(identifier, 'input', () => {
      verifiedBib = null;
      if (lookupContext) polarisLookup.invalidate(lookupContext);
      showSelectedContext();
      if (linking && !linkNeedsReload) {
        linkStatus.setAttribute('role', 'status');
        linkStatus.textContent = 'The identifier changed. Search Polaris to verify the BIB before continuing.';
      }
      updateResearchLinks();
    });
    listen(title, 'input', updateResearchLinks);
    listen(author, 'input', updateResearchLinks);
    listen(form, 'input', () => { editorDirty = true; });
    listen(form, 'change', () => { editorDirty = true; });
    const publication = selectWithHistorical(configuration.publicationOptions, request.publication);
    publication.setAttribute('aria-label', 'Publication timing');
    const exactDate = element('input', { type: 'date', value: request.exactPublicationDate || '' });
    const format = selectWithHistorical(configuration.availableFormats, request.format, configuration.formatLabels || {});
    format.setAttribute('aria-label', 'Format');
    const notes = element('textarea', { maxlength: '10000' });
    notes.value = request.notes || '';
    // Native textareas normalize SQL CRLF notes to LF. Their rendered value is
    // the edit baseline; an unrelated edit must retain the original notes.
    const baselineNotes = notes.value;
    const autohold = element('input', {
      type: 'checkbox',
      checked: request.autohold,
      disabled: request.capabilities?.canChangeWorkflowState !== true
    });
    const customFields = element('div', { className: 'custom-fields wide' });
    let customFieldControls = renderCustomFieldEditor(customFields, request, configuration, format.value);
    const controls = { title, author, identifier, bib, publication, exactDate, format, notes, autohold };
    const labels = { title: 'title', author: 'author', identifier: 'identifier', bib: 'BIB ID',
      publication: 'publication timing', exactDate: 'exact publication date', format: 'format', notes: 'notes', autohold: 'automatic-hold setting' };
    editControls.autohold = autohold;
    const value = control => control.type === 'checkbox' ? control.checked : control.value;
    const setValue = (control, draftValue) => {
      if (control.type === 'checkbox') control.checked = draftValue;
      else control.value = draftValue;
    };
    const baseline = Object.fromEntries(Object.entries(controls).map(([key, control]) => [key, value(control)]));
    editControls.baseline = baseline;
    const savedValue = field => field.custom ? customFieldValue(request.customFields?.[field.key])
      : singleLine(field.key) ? request[field.key] ?? '' : baseline[field.key];
    const controlFor = field => field.custom ? customFieldControls.get(field.key)?.input : controls[field.key];
    const matches = (field, left, right) => {
      if (field.custom) return sameCustomFieldValue(left, right);
      if (field.key === 'bib') {
        const bibId = positivePolarisId(left);
        return bibId === null ? left === right : bibId === positivePolarisId(right);
      }
      if (singleLine(field.key)) return trimText(left) === trimText(right);
      if (field.key === 'publication') return left.trim() === right.trim();
      return left === right;
    };
    // A conflicting draft identical to the new display cannot replace its
    // multiline source through this input. Keep it available for review.
    const matchesDisplay = field => !field.custom && singleLine(field.key) && field.value === baseline[field.key];
    const canUse = (control, field) => control && !control.disabled && !matchesDisplay(field) &&
      (control.tagName !== 'SELECT' || [...control.options].some(option => option.value === field.value));
    const recovered = (retained?.recovered || []).filter(field => !matches(field, field.value, savedValue(field)));

    captureDraft = () => ({
      fields: [
        ...Object.entries(controls).map(([key, control]) => ({ key, label: labels[key],
          value: singleLine(key) ? effectiveText(key) : value(control) })),
        ...[...customFieldControls].filter(([, field]) => field.mode !== 'hidden')
          .map(([key, field]) => ({ key, label: field.label, value: field.input.value, custom: true }))
      ].map(field => ({ ...field, baseline: savedValue(field) }))
        .filter(field => !matches(field, field.value, field.baseline)),
      recovered: [...recovered],
      verified: isVerifiedDraft(request) ? verifiedBib : null,
      linking, needsReload: linkNeedsReload
    });

    function restoreField(field) {
      const saved = savedValue(field), control = controlFor(field);
      if (matches(field, field.value, saved)) return;
      if (canUse(control, field) && matches(field, field.baseline, saved)) {
        setValue(control, field.value);
      } else if (!recovered.some(item => item.key === field.key && item.custom === field.custom &&
        matches(field, field.value, item.value))) {
        recovered.push(field);
      }
    }

    if (retained) {
      const fields = retained.fields || [];
      for (const field of fields.filter(item => !item.custom)) restoreField(field);
      customFieldControls = renderCustomFieldEditor(customFields, request, configuration, format.value, customFieldControls);
      for (const field of fields.filter(item => item.custom)) restoreField(field);
      if (retained.verified?.requestId === String(request.id)) verifiedBib = { ...retained.verified, version: request.version };
    }
    const recoveredPanel = element('div', { className: 'request-recovered-drafts blocked-callout wide', hidden: true });
    function renderRecovered() {
      recoveredPanel.hidden = recovered.length === 0;
      recoveredPanel.replaceChildren();
      if (!recovered.length) return;
      recoveredPanel.append(element('p', { role: 'alert',
        text: 'Review these unsaved values. You can copy them before leaving this request.' }));
      for (const field of recovered) {
        const control = controlFor(field), usable = canUse(control, field);
        const copyable = (label, fieldValue) => {
          const visible = typeof fieldValue === 'boolean' ? (fieldValue ? 'On' : 'Off') : fieldValue;
          const input = element(control?.tagName === 'TEXTAREA' || /[\r\n]/.test(visible) ? 'textarea' : 'input', {
            readonly: '', value: visible, placeholder: '(empty)'
          });
          return labeledInput(label, input);
        };
        function resolve(useDraft) {
          const index = recovered.indexOf(field);
          if (index === -1 || !form.isConnected || !isCurrent() || isPending() ||
              (useDraft && (!control?.isConnected || !canUse(control, field)))) return;
          recovered.splice(index, 1);
          interactionScope.touch();
          if (useDraft) {
            setValue(control, field.value);
            control.dispatchEvent(new window.Event(control === format ? 'change' : 'input', { bubbles: true }));
          }
          renderRecovered();
          updatePreview();
          (control && !control.disabled ? control : title).focus();
        }
        const actions = element('div', { className: 'form-actions' });
        if (usable) actions.append(commandButton(`Use draft for ${field.label}`, 'check', () => resolve(true)));
        actions.append(commandButton(`Discard draft for ${field.label}`, 'times', () => resolve(false)));
        recoveredPanel.append(element('div', {}, [
          usable || matchesDisplay(field) ? copyable(`Saved ${field.label}`, savedValue(field)) : null,
          copyable(`Unsaved ${field.label}`, field.value), actions
        ]));
      }
    }
    const pendingPreview = element('p', { className: 'pending-audit-preview wide', role: 'status' });
    const saveState = element('strong', { className: 'request-save-state', role: 'status', 'aria-live': 'polite' });
    const save = element('button', { type: 'submit', form: form.id, className: 'primary-button' }, [icon('save'), 'Save changes']);
    saveControl = save; saveStateControl = saveState;
    const revert = commandButton('Revert changes', 'undo', async () => {
      if (!form.isConnected || !isCurrent() || isPending()) return;
      if (editorDirty && !await confirmChanges({ title: 'Revert request changes?',
        message: 'Discard unsaved request changes and revert this editor?',
        confirmLabel: 'Revert changes', cancelLabel: 'Keep editing', tone: 'danger' }, draft, true)) return;
      retained = null;
      verifiedBib = null;
      if (lookupContext) polarisLookup.invalidate(lookupContext);
      interactionScope.release(draft);
      if (linking) context.endInlineAction(linkPanel);
      form.replaceWith(buildEditForm(request, configuration));
      const updated = root.querySelector('.edit-form');
      (updated.closest('[hidden]') ? root.querySelector('[role="tab"][aria-selected="true"]') : updated.querySelector('input'))?.focus();
      announce('Unsaved request changes discarded.');
    });
    revertControl = revert;
    const close = commandButton('Close', 'times', () => {
      if (form.isConnected && isCurrent()) closeDetail();
    });
    close.classList.add('request-detail-close');
    const selectedBibForEdit = () => !bib.disabled && !hasAuthoritativeBib(request) && isVerifiedDraft(request)
      ? selectedStaffBibId(verifiedBib, request.id, bib.value) : null;
    function updatePreview() {
      const changed = [];
      const identifierChanged = !identifier.disabled && trimText(effectiveText('identifier')) !== trimText(request.identifier);
      const bibChanged = !bib.disabled && positivePolarisId(bib.value) !== positivePolarisId(request.bibid);
      const selectedBib = selectedBibForEdit();
      let bibVerified = request.bibidStaffVerified === true;
      if (identifierChanged || bibChanged) bibVerified = false;
      if (selectedBib) bibVerified = true;
      if (trimText(effectiveText('title')) !== request.title) changed.push('title');
      if ((trimText(effectiveText('author')) || null) !== (request.author || null)) changed.push('author');
      if (identifierChanged) changed.push('identifier');
      if (bibChanged) changed.push('BIB ID');
      if (bibVerified !== (request.bibidStaffVerified === true)) changed.push('BIB verification');
      if ((publication.value.trim() || null) !== (request.publication || null)) changed.push('publication timing');
      if (exactDate.value !== (request.exactPublicationDate || '')) changed.push('exact publication date');
      if (format.value !== (request.format || '')) changed.push('format');
      const holdChanged = isAutomaticHoldDraftChanged();
      if (holdChanged) changed.push('automatic hold');
      linkHoldWarning.hidden = !holdChanged || linkNeedsReload;
      if (!linkNeedsReload) completeLink.disabled = holdChanged;
      if (notes.value !== baselineNotes) changed.push('notes');
      if ([...customFieldControls].some(([key, control]) => control.mode !== 'hidden' &&
          !sameCustomFieldValue(control.input.value, customFieldValue(request.customFields?.[key])))) changed.push('custom fields');
      const claimantId = request.claimedByStaffUserId == null ? null : String(request.claimedByStaffUserId);
      const actorId = actor?.id == null ? null : String(actor.id);
      if (actorId && claimantId !== actorId) changed.push(claimantId ? 'claim transfer' : 'staff claim');
      const editableDirty = changed.some(item => item !== 'claim transfer' && item !== 'staff claim');
      editorDirty = editableDirty || recovered.length > 0;
      pendingPreview.textContent = changed.length
        ? `Pending changes (not saved): ${changed.join(', ')}.`
        : 'No pending changes.';
      pendingPreview.hidden = !editableDirty;
      saveState.textContent = editableDirty ? 'Unsaved changes' : recovered.length ? 'Unsaved values to review' : 'All changes saved';
      saveState.dataset.state = editorDirty ? 'dirty' : 'clean';
      save.disabled = Boolean(refreshRequiredMessage) || !editableDirty;
      revert.disabled = Boolean(refreshRequiredMessage) || !editorDirty;
      onDirtyChange(editorDirty, holdChanged);
    }
    listen(format, 'change', () => {
      customFieldControls = renderCustomFieldEditor(customFields, request, configuration, format.value, customFieldControls);
      renderRecovered();
      updatePreview();
    });
    listen(form, 'input', updatePreview);
    listen(form, 'change', updatePreview);
    form.append(
      recoveredPanel,
      labeledInput('Title', title),
      labeledInput('Author', author),
      identifierField('Identifier', identifier),
      identifierField('BIB ID', bib,
        request.status === 'outstanding_purchase' && request.autohold === true && positivePolarisId(request.bibid) === null
          ? 'Required for Ready for hold' : ''),
      element('div', { className: 'wide polaris-edit-tools' }, [linkPanel, searchButton,
        element('div', { className: 'request-research-links', hidden: true }), selectedContext]),
      labeledInput('Publication timing', publication),
      labeledInput('Exact publication date', exactDate),
      labeledInput('Format', format),
      element('label', { className: 'form-field form-field-checkbox' }, [element('span', { text: 'Automatically place hold' }), autohold]),
      customFields,
      labeledInput('Notes', notes, 'wide')
    );
    const footer = element('footer', { className: 'request-save-footer wide' }, [
      element('div', { className: 'request-save-feedback' }, [saveState, pendingPreview]),
      element('div', { className: 'form-actions' }, [save, revert, close])
    ]);
    if (footerRoot) footerRoot.replaceChildren(footer); else form.append(footer);
    renderRecovered();
    updatePreview();
    showSelectedContext();
    listen(form, 'submit', async event => {
      event.preventDefault();
      if (save.disabled || !form.isConnected || !admit({ consumes: draft })) return;
      if (!bib.disabled && bib.value.trim() && positivePolarisId(bib.value) === null) {
        announce('Enter a positive Polaris BIB ID up to 2147483647.', 'error');
        bib.focus();
        return;
      }
      const bibWillChange = !bib.disabled && positivePolarisId(bib.value) !== request.bibid;
      const selectedBibId = selectedBibForEdit();
      const bibSelected = Boolean(selectedBibId);
      const turnsOffHoldForBib = request.autohold && !autohold.checked && Boolean(request.bibid);
      const closesExistingNoHold = Boolean(request.bibid) && !autohold.checked &&
        (request.status === 'outstanding_purchase' || request.status === 'pending_hold');
      const noAutoHoldConsequence = request.status === 'outstanding_purchase' || request.status === 'pending_hold'
        ? 'Save with automatic hold off? This request will close without placing a hold.'
        : 'Save with automatic hold off? Advancing this request with a verified BIB will close it without placing a hold.';
      const warnings = [];
      if ((bibWillChange || bibSelected || turnsOffHoldForBib || closesExistingNoHold) && !autohold.checked) {
        warnings.push(noAutoHoldConsequence);
      }
      if (request.claimType === 'automatic_format_rule') {
        const claimantId = request.claimedByStaffUserId == null ? null : String(request.claimedByStaffUserId);
        const transfersClaim = claimantId && claimantId !== String(actor?.id);
        const formatConsequence = format.value !== request.format
          ? `Change the format from ${request.formatLabel || request.format} to ${format.selectedOptions[0]?.textContent || format.value}?`
          : 'Save these request edits?';
        const claimConsequence = transfersClaim
          ? 'This transfers the automatic format claim from the current claimant to your manual claim.'
          : format.value !== request.format
            ? 'The new format rule may reassign or clear the automatic claim.'
            : 'Your automatic claim will remain.';
        warnings.push(`${formatConsequence} ${claimConsequence}`);
      }
      if (warnings.length && !await confirmChanges({ title: 'Save request changes?', message: warnings.join('\n\n'),
        confirmLabel: 'Save changes' }, draft)) return;
      if (!isCurrent() || !form.isConnected) return;
      saveState.textContent = 'Saving changes…';
      saveState.dataset.state = 'saving';
      const outcome = await mutate(`/api/asap/staff/title-requests/${request.id}/action`, {
        version: request.version,
        action: 'edit',
        title: effectiveText('title'),
        author: effectiveText('author'),
        identifier: identifier.disabled ? request.identifier : trimText(effectiveText('identifier')) || null,
        bibid: bib.disabled ? request.bibid : positivePolarisId(bib.value),
        ...(selectedBibId
          ? { staffSelectedBibId: selectedBibId }
          : {}),
        publication: publication.value,
        exactPublicationDate: exactDate.value || null,
        format: format.value,
        autohold: autohold.checked,
        notes: notes.value === baselineNotes ? request.notes || '' : notes.value,
        customFields: collectCustomFields(request, customFieldControls)
      }, 'Request changes saved.', draft);
      if (outcome?.refreshRequired) return;
      if (refreshRequiredMessage) return;
      if (isCurrent() && form.isConnected) {
        updatePreview();
        saveState.textContent = `Changes were not saved. ${outcome?.message || 'Review the error before trying again.'}`;
        saveState.dataset.state = 'error';
      }
    });
    // Revert replaces this mount too; repopulate from the retained configuration
    // and the new controls without waiting for another configuration request.
    renderEditorLinks(form.querySelector('.request-research-links'));
    return form;
  }

  return {
    build: () => buildEditForm(request, configuration),
    loadResearch: () => loadResearchConfiguration(request),
    isDirty: () => editorDirty, draft: () => editorDraft,
    hasSavedBibInForm: () => positivePolarisId(editControls?.bib.value) === request.bibid,
    isAutomaticHoldDraftChanged,
    requireAuthoritativeRefresh(message) {
      refreshRequiredMessage = message;
      if (saveControl?.isConnected) saveControl.disabled = true;
      if (revertControl?.isConnected) revertControl.disabled = true;
      if (saveStateControl?.isConnected) {
        saveStateControl.textContent = message;
        saveStateControl.dataset.state = 'error';
      }
    },
    isVerifiedDraft: () => isVerifiedDraft(request), hasAuthoritativeBib: () => hasAuthoritativeBib(request),
    focusBib() {
      if (!isCurrent()) return false;
      const bib = editControls?.bib;
      if (bib?.isConnected) {
        // Center the field in the scrolling pane so the fixed save footer does
        // not cover it on short mobile viewports or at high browser zoom.
        bib.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        if (!bib.disabled) {
          bib.focus({ preventScroll: true });
          return true;
        }
        const lock = bib.closest('.form-field')?.querySelector('.field-lock');
        if (lock?.isConnected) {
          lock.scrollIntoView?.({ block: 'center', inline: 'nearest' });
          lock.focus({ preventScroll: true });
          return true;
        }
        return false;
      }
      const blocker = root.querySelector('.request-details-panel .blocked-callout[tabindex="-1"]');
      if (blocker?.isConnected) {
        blocker.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        blocker.focus({ preventScroll: true });
        return true;
      }
      return false;
    },
    beginBibLink: (...args) => beginBibLink(...args), cancelBibLink: () => cancelBibLink(),
    captureDraft: () => captureDraft(), showBibLinkError: (...args) => showBibLinkError(...args),
    needsBibLinkReload: () => needsBibLinkReload(),
    restoreBibLink() {
      if (retained?.linking && request.status === 'suggestion') beginBibLink();
    },
    acceptedVerification(next, body) {
      if (body?.action !== 'edit' || next.bibidStaffVerified !== true || !verifiedBib ||
          verifiedBib.requestId !== next.id || verifiedBib.bibId !== next.bibid ||
          verifiedBib.identifier !== trimText(next.identifier)) return null;
      return Object.freeze({ ...verifiedBib, version: next.version });
    },
    invalidate() { reads.begin('research-configuration').abort(); if (lookupContext) polarisLookup.invalidate(lookupContext); },
    dispose() { formEvents?.abort(); reads.begin('research-configuration').abort(); if (lookupContext) polarisLookup.close(lookupContext); interactionScope.release(editorDraft); }
  };
}
