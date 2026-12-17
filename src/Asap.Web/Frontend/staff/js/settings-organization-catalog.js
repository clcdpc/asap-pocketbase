import { property } from './settings-values.js';

export function isLibraryOrganization(organization) {
  return Number(organization?.id) > 1 && Number(organization?.organizationCodeId) === 2;
}

export function organizationCatalogRows(response) {
  const values = response?.data ?? response;
  if (!Array.isArray(values) || values.length === 0 || response?.code !== undefined && response.code !== 'ok') {
    throw new Error('The organization list is incomplete. Refresh to try again.');
  }
  const ids = new Set();
  const rows = [];
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !Number.isSafeInteger(value.id) || value.id < 1 || value.id > 2147483647 || ids.has(value.id) ||
        typeof value.name !== 'string' || !value.name.trim() ||
        !Object.prototype.hasOwnProperty.call(value, 'organizationCodeId') ||
        value.organizationCodeId !== null && !Number.isSafeInteger(value.organizationCodeId) ||
        !Object.prototype.hasOwnProperty.call(value, 'parentOrganizationId') ||
        value.parentOrganizationId !== null && !Number.isSafeInteger(value.parentOrganizationId) ||
        typeof value.isActive !== 'boolean' || typeof value.version !== 'string' || !value.version.trim()) {
      throw new Error('The organization list is malformed or incomplete. Refresh to try again.');
    }
    ids.add(value.id);
    rows.push(value);
  }

  return rows;
}

export function validateOrganizationCatalog(response, scope, settingsData, superAdmin) {
  const rows = organizationCatalogRows(response);
  const systemSettings = property(property(settingsData, 'stored'), 'systemSettings');
  const expectedLibraries = property(systemSettings, 'libraryOrgIds');
  // Inactive libraries remain selectable. A library admin's catalog can be scoped.
  if (scope !== 'system' && (!Array.isArray(expectedLibraries) || !expectedLibraries.includes(Number(scope)) ||
      !rows.some(row => isLibraryOrganization(row) && String(row.id) === scope))) {
    throw new Error('The organization list or participation snapshot is incomplete for the selected library. Reload settings before saving.');
  }
  if (superAdmin) {
    if (!rows.some(row => row.id === 1)) {
      throw new Error('The organization list is missing the system organization. Reload settings before saving.');
    }
    const expectedEnabled = property(systemSettings, 'enabledLibraryOrgIds');
    if (!Array.isArray(expectedEnabled) || expectedEnabled.some(id => !Number.isSafeInteger(id) || id <= 1) ||
        new Set(expectedEnabled).size !== expectedEnabled.length ||
        !Array.isArray(expectedLibraries) || expectedLibraries.some(id => !Number.isSafeInteger(id) || id <= 1) ||
        new Set(expectedLibraries).size !== expectedLibraries.length) {
      throw new Error('The saved participation snapshot is incomplete. Reload settings before saving.');
    }
    const libraryRows = rows.filter(isLibraryOrganization).map(item => item.id).sort((first, second) => first - second);
    const expectedLibraryRows = [...expectedLibraries].sort((first, second) => first - second);
    if (JSON.stringify(libraryRows) !== JSON.stringify(expectedLibraryRows)) {
      throw new Error('The organization list is missing library rows. Reload settings before saving.');
    }
    const activeRows = rows.filter(item => isLibraryOrganization(item) && item.isActive)
      .map(item => item.id).sort((first, second) => first - second);
    const expectedRows = [...expectedEnabled].sort((first, second) => first - second);
    if (JSON.stringify(activeRows) !== JSON.stringify(expectedRows)) {
      throw new Error('The organization list is missing active libraries. Reload settings before saving.');
    }
  }

  return rows;
}
