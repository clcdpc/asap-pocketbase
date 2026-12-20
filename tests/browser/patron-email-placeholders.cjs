'use strict';

// Expected picker contents in display order, independent of the server catalog.
const common = ['name', 'title', 'author', 'format', 'barcode', 'firstName', 'lastName',
  'libraryName', 'requestId', 'submissionDate', 'patronPortalUrl'];
const early = [...common, 'maskedBarcode', 'autoHold', 'preferredPickupLocation'];

module.exports = {
  suggestion_submitted: [...early, 'identifier', 'publication'],
  purchase_approved: early,
  already_owned_pending: [...common, 'identifier'],
  already_owned_closed: [...common, 'identifier'],
  hold_placed: [...common, 'maskedBarcode', 'pickupLocation'],
  rejected: common
};
