import { loginForm, suggestionForm, selectedLibraryOrgId, rememberLibraryOrgId } from './state.js';
import { loginPatron, logoutPatron, restorePatronSession, SessionExpiredError } from './api.js';
import { authToken, setAuthToken, setSubmitOutcomeUnknown, submitOutcomeUnknown, submitInProgress, setSubmitInProgress } from './state.js';
import { applyLoadedUiText, restoreSystemUiText, uiConfig } from './config.js';
import { applyUiConfig, updateFormatUI } from './form-ui.js';
import { showLoginStep, showSuggestionStep } from './steps.js';
import { byId, setText, setVisible, setDisabled } from './dom.js';
import { renderPatronText, applyPatronTextPlaceholders } from './html.js';

let authOperation = 0;

function beginAuthOperation() {
  authOperation += 1;
  return authOperation;
}

function isCurrentAuthOperation(operation) {
  return operation === authOperation;
}

export function captureAuthOperation() {
  return authOperation;
}

export function isCurrentAuthContext(operation, token) {
  return isCurrentAuthOperation(operation) && authToken === token;
}

export function setLoginBusy(isBusy) {
  const btn = byId('login-btn');
  if (!btn) return;
  btn.disabled = Boolean(isBusy);
  btn.textContent = isBusy ? 'Logging in...' : 'Next';
}

export function showLoginError(message, retryCard = false) {
  const errorDiv = byId('login-error');
  if (!errorDiv) return;
  errorDiv.classList.remove('hidden');
  errorDiv.textContent = message || 'Incorrect Login - Please try again';
  if (retryCard) {
    byId('pin').value = '';
    byId('barcode').focus();
    byId('barcode').select();
  } else {
    errorDiv.focus();
  }
}

export function populatePatronIdentity(result, submittedBarcode) {
  setText('display-barcode', submittedBarcode);

  const email = result.email || (result.record && result.record.email);
  if (email) {
    setText('display-email', email);
    setVisible('no-email-msg', false);
  } else {
    setText('display-email', '');
    const noEmail = byId('no-email-msg');
    if (noEmail) renderPatronText(noEmail, applyPatronTextPlaceholders(uiConfig.noEmailMessage || 'No email is specified on your library account, which means we won\'t be able to send you updates regarding your suggestion. Please contact the library to add an email address to your account if you would like to receive status updates.', uiConfig));
    setVisible('no-email-msg', true);
  }

  populatePickupSelector(result);
}

function populatePickupSelector(result) {
  const container = byId('pickup-branch-container');
  const select = byId('preferred-pickup-branch');
  const warning = byId('pickup-branch-warning');
  const submitBtn = byId('submit-btn');
  if (!container || !select) return;

  const branches = Array.isArray(result.pickupBranches) ? result.pickupBranches : [];
  const selectedId = String(result.selectedPickupBranchId || '');
  const warningText = String(result.pickupBranchWarning || '');

  select.replaceChildren();
  const blank = document.createElement('option');
  blank.value = '';
  blank.textContent = 'Select a pickup location...';
  select.appendChild(blank);

  branches.forEach((branch) => {
    const option = document.createElement('option');
    option.value = String(branch.id || '');
    option.textContent = String(branch.label || branch.name || branch.id || '');
    select.appendChild(option);
  });

  select.value = selectedId;
  setVisible(container, true);
  setDisabled(select, branches.length === 0);

  const hasValidSelection = !!select.value;
  if (warning) {
    const message = warningText || (branches.length === 0 ? 'No pickup locations are currently available for this account. Please contact staff.' : '');
    warning.textContent = message;
    warning.classList.toggle('hidden', !message);
  }
  if (submitBtn) {
    submitBtn.disabled = submitInProgress || submitOutcomeUnknown || !hasValidSelection || branches.length === 0;
  }

  if (!select.dataset.pickupBound) {
    select.addEventListener('change', () => {
      const ok = !!select.value;
      if (submitBtn) submitBtn.disabled = submitInProgress || submitOutcomeUnknown || !ok;
    });
    select.dataset.pickupBound = 'true';
  }
}

export async function handleLoginSubmit(event) {
  event.preventDefault();
  const operation = beginAuthOperation();
  if (authToken) setAuthToken('');
  setLoginBusy(true);
  setVisible('login-error', false);

  const data = Object.fromEntries(new FormData(loginForm).entries());
  try {
    const orgId = selectedLibraryOrgId();
    if (orgId) data.libraryOrgId = orgId;

    const result = await loginPatron(data);
    if (!isCurrentAuthOperation(operation)) return;
    setAuthToken(result.token);

    rememberLibraryOrgId(result.effectiveLibraryOrgId);

    if (result.ui_text) {
      applyLoadedUiText(result);
      applyUiConfig();
    }

    populatePatronIdentity(result, data.username);
    showSuggestionStep();
  } catch (err) {
    if (!isCurrentAuthOperation(operation)) return;
    setLoginBusy(false);
    if (data.username !== byId('barcode').value || data.password !== byId('pin').value) return;
    showLoginError(err.message, err.response?.code === 'patron_library_scope_changed');
  }
}

export async function logout() {
  const operation = beginAuthOperation();
  try {
    if (authToken) await logoutPatron();
  } catch (err) {
    console.error('Server logout failed', err);
  } finally {
    if (isCurrentAuthOperation(operation)) clearPatronState();
  }
}

function clearPatronState() {
  setAuthToken('');
  setSubmitOutcomeUnknown(false);
  setSubmitInProgress(false);
  const submitButton = byId('submit-btn');
  if (submitButton) {
    submitButton.disabled = false;
    submitButton.textContent = 'Submit';
  }
  if (loginForm) loginForm.reset();
  if (suggestionForm) suggestionForm.reset();
  setLoginBusy(false);
  setVisible('login-error', false);
  setVisible('submit-error', false);
  if (selectedLibraryOrgId()) {
    updateFormatUI();
  } else {
    restoreSystemUiText();
    applyUiConfig();
  }
  showLoginStep();
}

export async function restoreSession(expectedOperation = authOperation) {
  if (!authToken || authOperation !== expectedOperation) return;
  const operation = beginAuthOperation();
  const restoredToken = authToken;
  try {
    const result = await restorePatronSession();
    if (!isCurrentAuthOperation(operation) || authToken !== restoredToken) return;
    if (result.ui_text) {
      applyLoadedUiText(result);
      applyUiConfig();
    }
    populatePatronIdentity(result, result.barcode || '');
    showSuggestionStep();
  } catch (err) {
    if (!isCurrentAuthOperation(operation) || (authToken && authToken !== restoredToken)) return;
    if (byId('step-login').classList.contains('hidden')) {
      clearPatronState();
    } else {
      // A background restore must not clear a card already being typed.
      setAuthToken('');
      if (byId('barcode').value || byId('pin').value) return;
    }
    if (err.status !== 401) {
      showLoginError(err.message || 'Current patron information could not be loaded.',
        err.response?.code === 'patron_library_scope_changed');
    }
  }
}

export function handleSessionExpired(error) {
  if (!(error instanceof SessionExpiredError) && error.status !== 401) return false;
  if (error.requestToken && authToken && error.requestToken !== authToken) return true;
  beginAuthOperation();
  clearPatronState();
  showLoginError('Your session has expired. Please log in again.');
  return true;
}

export function bindAuthEvents() {
  if (loginForm) loginForm.addEventListener('submit', handleLoginSubmit);

  document.querySelectorAll('.btn-logout').forEach(btn => {
    btn.addEventListener('click', async event => {
      event.preventDefault();
      await logout();
    });
  });
}
