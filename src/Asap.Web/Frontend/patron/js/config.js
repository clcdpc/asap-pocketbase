import { defaultPublicationOptions, fieldKeys, formatKeys, setAdditionalFieldDefinitions, selectedLibraryOrgId, rememberLibraryOrgId } from './state.js';
import { loadPatronConfig } from './api.js';
import { normalizeFormatRules } from './form-rules.js';

export const defaultFormatRules = {
  book: {
    messageBehavior: 'none',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Author' },
      identifier: { mode: 'optional', label: 'Identifier number' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  },
  audiobook_cd: {
    messageBehavior: 'none',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Author' },
      identifier: { mode: 'optional', label: 'Identifier number' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  },
  dvd: {
    messageBehavior: 'none',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Director/Actors/Producer' },
      identifier: { mode: 'hidden', label: 'UPC' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  },
  music_cd: {
    messageBehavior: 'none',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Artist' },
      identifier: { mode: 'hidden', label: 'UPC' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  },
  ebook: {
    messageBehavior: 'message',
    message: 'This is an eBook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Author' },
      identifier: { mode: 'optional', label: 'Identifier number' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  },
  eaudiobook: {
    messageBehavior: 'message',
    message: 'This is an eAudiobook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm',
    fields: {
      title: { mode: 'required', label: 'Title' },
      author: { mode: 'required', label: 'Author' },
      identifier: { mode: 'optional', label: 'Identifier number' },
      publication: { mode: 'required', label: 'Publication Timing' }
    }
  }
};

export const defaultUiText = {
  successTitle: 'Suggestion Submitted',
  successMessage: 'You have successfully submitted your material suggestion! Check your email inbox for status updates.\n\nThank you for using our suggestion service.',
  alreadySubmittedMessage: 'This suggestion has already been submitted from your account. Your previous request was submitted on {{duplicate_date}} and is currently {{duplicate_status}}.\n\nThank you for using this library\'s suggestion service.',
  pageTitle: 'Material Suggestion',
  barcodeLabel: 'Library Card',
  pinLabel: 'Pin',
  publicationOptions: defaultPublicationOptions,
  formatRules: defaultFormatRules
};

export let publicationOptions = defaultPublicationOptions.slice();
export let uiConfig = { ...defaultUiText };
export let formatRules = normalizeFormatRules(defaultFormatRules, defaultFormatRules, formatKeys, fieldKeys);
let uiConfigVersion = 0;
let systemUiText = defaultUiText;

export function captureUiConfigVersion() {
  return uiConfigVersion;
}

export function getConfigUrl() {
  const orgId = selectedLibraryOrgId();
  if (orgId) rememberLibraryOrgId(orgId);

  let url = '/api/asap/config?t=' + Date.now();
  if (orgId) {
    url += '&libraryOrgId=' + encodeURIComponent(orgId);
  }
  return url;
}

export function normalizeUiConfig(config) {
  if (!config) return {};
  if (config.ui_text && typeof config.ui_text === 'object') {
    return { ...config.ui_text, logoUrl: config.logoUrl || config.ui_text.logoUrl };
  }
  return config;
}

export function normalizePublicationOptions(options) {
  const raw = Array.isArray(options) ? options : String(options || '').split(/\r?\n/);
  const cleaned = raw
    .filter(option => !(option && typeof option === 'object') || option.enabled !== false)
    .map(option => String(option && typeof option === 'object' ? option.label : option || '').trim())
    .filter(Boolean);
  if (cleaned.length === 0 && !Array.isArray(options)) {
    return defaultPublicationOptions.slice();
  }
  return Array.from(new Set(cleaned));
}

export function setPublicationOptions(options) {
  const next = normalizePublicationOptions(options);
  publicationOptions.splice(0, publicationOptions.length, ...next);
}

export function applyLoadedUiText(config) {
  uiConfigVersion += 1;
  const nextConfig = normalizeUiConfig(config);
  Object.assign(uiConfig, nextConfig);
  if (uiConfig.formatRules) {
    const nextRules = normalizeFormatRules(uiConfig.formatRules, defaultFormatRules, formatKeys, fieldKeys);
    // Clear existing keys to ensure a clean merge
    Object.keys(formatRules).forEach(key => delete formatRules[key]);
    Object.assign(formatRules, nextRules);
    uiConfig.formatRules = formatRules;
  }
  setAdditionalFieldDefinitions(Array.isArray(uiConfig.additionalFieldDefinitions) ? uiConfig.additionalFieldDefinitions : []);
  setPublicationOptions(uiConfig.publicationOptions);
  return nextConfig;
}

export function applySuccessConfig(config) {
  const nextConfig = normalizeUiConfig(config);
  if (nextConfig.successTitle || nextConfig.successMessage) {
    applyLoadedUiText(nextConfig);
  }
}

export function restoreSystemUiText() {
  uiConfig = { ...defaultUiText };
  applyLoadedUiText(systemUiText);
}

export async function loadInitialConfig() {
  const generic = !selectedLibraryOrgId();
  try {
    const config = await loadPatronConfig(getConfigUrl());
    // Keep the public response separate from the mutable session configuration,
    // even when a sign-in finishes before this request.
    if (generic) systemUiText = config;
    return config;
  } catch (err) {
    console.error('Failed to load config', err);
    return null;
  }
}
