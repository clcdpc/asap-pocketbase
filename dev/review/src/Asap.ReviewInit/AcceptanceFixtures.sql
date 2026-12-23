-- Independent synthetic scenarios. Never repair/reset a consumed fixture on restart.
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @book bigint =
    (SELECT Id FROM asap.MaterialFormat WHERE OwnerOrganizationId = 1 AND Code = N'book');
DECLARE @now datetime2(7) = SYSUTCDATETIME();

INSERT INTO asap.TitleRequest
    (LibraryOrganizationId, PatronOrganizationId, Barcode, Email,
     NameFirst, NameLast, PatronCodeId, PatronCodeDescription, PreferredPickupBranchId,
     PreferredPickupBranchName, LibraryNameSnapshot, Title, Author, AutoHold,
     MaterialFormatId, Status, BibId, BibIdStaffVerified, Notes, CreatedUtc, UpdatedUtc, PatronIdSnapshot)
SELECT 2, 2, N'ACCEPTANCE' + f.Suffix,
    N'acceptance@example.org', N'Synthetic', N'Reviewer', 1, N'Adult', 101,
    N'Main Library', N'Review Library', N'Acceptance ' + f.Scenario, N'Synthetic author',
    f.AutoHold, @book, N'suggestion', f.BibId, f.Verified,
    N'Acceptance fixture draft baseline', @now, @now, CONVERT(int, f.Suffix)
FROM (VALUES
    (N'purchase-reminder-on',  N'41001', 1, NULL, 0),
    (N'purchase-reminder-off', N'41002', 1, NULL, 0),
    (N'purchase-hold',         N'41003', 1, 941003, 1),
    (N'purchase-no-hold',      N'41004', 0, 941004, 1),
    (N'purchase-duplicate',    N'41005', 1, NULL, 0),
    (N'reject',                N'41006', 1, NULL, 0),
    (N'draft',                 N'41007', 1, NULL, 0),
    (N'close-reopen',          N'41008', 1, NULL, 0),
    (N'stale-action',          N'41009', 1, NULL, 0),
    (N'unverified',            N'41010', 1, 941010, 0),
    (N'stale-consent',         N'41011', 1, NULL, 0)
) f(Scenario, Suffix, AutoHold, BibId, Verified)
WHERE NOT EXISTS (SELECT 1 FROM asap.TitleRequest r WHERE r.Barcode = N'ACCEPTANCE' + f.Suffix);

-- D1 read-only states: ordinary closure, durable successful hold protection, and a
-- deterministic history with bigint ties. Existing PR410 fixtures stay pristine.
INSERT INTO asap.TitleRequest
    (LibraryOrganizationId, PatronOrganizationId, Barcode, Email,
     NameFirst, NameLast, PreferredPickupBranchId, PreferredPickupBranchName,
     LibraryNameSnapshot, Title, Author, AutoHold, MaterialFormatId, Status,
     CloseReason, Notes, CreatedUtc, UpdatedUtc, PatronIdSnapshot)
SELECT 2, 2, N'ACCEPTANCE' + f.Suffix,
    N'acceptance@example.org', N'Synthetic', N'Reviewer with a long patron name for wrapping', 101,
    N'Main Library', N'Review Library', N'Acceptance ' + f.Scenario, N'Synthetic author',
    1, @book, f.Status, f.CloseReason,
    N'Acceptance fixture draft baseline', '2026-10-21T12:00:00', '2026-10-23T12:00:00', CONVERT(int, f.Suffix)
FROM (VALUES
    (N'd1-closed', N'41013', N'closed', N'rejected', 0),
    (N'd1-protected', N'41014', N'closed', N'hold_completed', 1),
    (N'd1-history', N'41015', N'suggestion', NULL, 0)
) f(Scenario, Suffix, Status, CloseReason, Protected)
WHERE NOT EXISTS (SELECT 1 FROM asap.TitleRequest r WHERE r.Barcode = N'ACCEPTANCE' + f.Suffix);

INSERT INTO asap.HoldPlacementOperation
    (TitleRequestId, PatronBarcodeSnapshot, BibIdSnapshot, AttemptNumber, State, Phase,
     ExecutionEpoch, RequestStartedUtc, CompletedUtc)
SELECT r.Id, r.Barcode, 9001, 1, N'succeeded', N'result_recorded', 1, @now, @now
FROM asap.TitleRequest r
WHERE r.Barcode = N'ACCEPTANCE41014'
  AND NOT EXISTS (SELECT 1 FROM asap.HoldPlacementOperation op WHERE op.TitleRequestId = r.Id);

IF NOT EXISTS (SELECT 1 FROM asap.TitleRequestEvent e JOIN asap.TitleRequest r ON r.Id = e.TitleRequestId
               WHERE r.Barcode = N'ACCEPTANCE41015')
BEGIN
    SET IDENTITY_INSERT asap.TitleRequestEvent ON;
    INSERT INTO asap.TitleRequestEvent (Id, TitleRequestId, EventType, ActorType, ActorName, Message, CreatedUtc)
    SELECT f.Id, r.Id, f.EventType, N'system', N'Synthetic acceptance', f.Message, f.CreatedUtc
    FROM asap.TitleRequest r CROSS JOIN (VALUES
        (CONVERT(bigint, 9007199254740992), N'created', N'D1 created', CONVERT(datetime2(7), '2026-10-21T12:00:00')),
        (CONVERT(bigint, 9007199254740993), N'edited', N'D1 earlier tied event', CONVERT(datetime2(7), '2026-10-23T12:00:00')),
        (CONVERT(bigint, 9007199254740994), N'edited', N'D1 newest tied event', CONVERT(datetime2(7), '2026-10-23T12:00:00'))
    ) f(Id, EventType, Message, CreatedUtc)
    WHERE r.Barcode = N'ACCEPTANCE41015';
    SET IDENTITY_INSERT asap.TitleRequestEvent OFF;
END;

IF NOT EXISTS (SELECT 1 FROM asap.AdditionalCopyRequest WHERE BibId = 941012)
    INSERT INTO asap.AdditionalCopyRequest
        (LibraryOrganizationId, LibraryNameSnapshot, BibId, TrustedBibId, Title, Author,
         MaterialFormatId, FormatSnapshot, Status, CreatedByDisplayName, CreatedUtc, UpdatedUtc)
    VALUES (2, N'Review Library', 941012, 941012, N'Acceptance additional copy',
        N'Synthetic author', @book, N'Book', N'open', N'Acceptance seed', @now, @now);

IF NOT EXISTS (SELECT 1 FROM asap.EmailTemplate
               WHERE OrganizationId = 2 AND TemplateKey = N'rejection:acceptance-pr410-rejection')
    INSERT INTO asap.EmailTemplate
        (OrganizationId, TemplateKey, DisplayName, SubjectTemplate, BodyTemplate, IsHidden, IsCustom, SortOrder)
    VALUES (2, N'rejection:acceptance-pr410-rejection', N'Acceptance rejection',
        N'Review decision for {{title}}', N'Hello {{name}}, this synthetic review request was declined.', 0, 1, 999);

-- A library-only synthetic sender. Do not overwrite existing reviewer settings.
IF NOT EXISTS (SELECT 1 FROM asap.EmailSettings WHERE OrganizationId = 2)
    INSERT INTO asap.EmailSettings (OrganizationId, FromAddress, FromName, UpdatedUtc)
    VALUES (2, N'review@example.org', N'ASAP review', @now);

-- Settings discard edits an existing library override through the real editor.
-- Inherited fields are deliberately disabled by the application.
IF NOT EXISTS (SELECT 1 FROM asap.PatronSettings WHERE OrganizationId = 2)
    INSERT INTO asap.PatronSettings (OrganizationId, SuccessTitle, UpdatedUtc)
    VALUES (2, N'Acceptance suggestion received', @now);
-- Read-only S1 browser drafts use real SQL selections, including an unavailable
-- but valid saved ID, and the seeded system provider definitions.
IF NOT EXISTS (SELECT 1 FROM asap.PatronCodeEligibilityMember WHERE OrganizationId = 1)
    INSERT INTO asap.PatronCodeEligibilityMember (OrganizationId, PatronCodeId)
    VALUES (1, 1), (1, 77);

-- Q1 presentation/navigation only: 24 extra open tasks plus the two existing
-- copy seeds cross the 25-row page boundary. No acceptance scenario mutates them.
-- I390 draft-only review: one enabled requirement and one retained disabled
-- rule. These library-owned records never change application schema or guards.
INSERT INTO asap.PatronCustomField (LibraryOrganizationId, FieldKey, FieldType, Label, IsEnabled, SortOrder)
SELECT 2, f.FieldKey, N'text', f.Label, f.IsEnabled, f.SortOrder
FROM (VALUES
    (N'i390_note', N'Synthetic recommendation details', 1, 910),
    (N'i390_retired', N'Synthetic retired field', 0, 920)
) f(FieldKey, Label, IsEnabled, SortOrder)
WHERE NOT EXISTS (SELECT 1 FROM asap.PatronCustomField d WHERE d.LibraryOrganizationId = 2 AND d.FieldKey = f.FieldKey);

INSERT INTO asap.MaterialFormatCustomFieldRule (LibraryOrganizationId, MaterialFormatId, PatronCustomFieldId, Mode, LabelOverride)
SELECT 2, @book, d.Id, N'required', CASE WHEN d.FieldKey = N'i390_retired' THEN N'Retained historical label' ELSE NULL END
FROM asap.PatronCustomField d
WHERE d.LibraryOrganizationId = 2 AND d.FieldKey IN (N'i390_note', N'i390_retired')
    AND NOT EXISTS (SELECT 1 FROM asap.MaterialFormatCustomFieldRule r
        WHERE r.LibraryOrganizationId = 2 AND r.MaterialFormatId = @book AND r.PatronCustomFieldId = d.Id);

UPDATE asap.SystemSettings SET LeapBibUrlPattern = N'https://catalog.example.org/bib/{{bibid}}'
WHERE OrganizationId = 1 AND NULLIF(LTRIM(RTRIM(LeapBibUrlPattern)), N'') IS NULL;
IF NOT EXISTS (SELECT 1 FROM asap.Organization WHERE Id = 3)
    INSERT INTO asap.Organization (Id, DisplayName, Abbreviation, IsActive, LastSyncedUtc, OrganizationCodeId, ParentOrganizationId)
    VALUES (3, N'Q1 Synthetic Library with a deliberately long display name for wrapping', N'Q1', 1, @now, 2, 1);
IF NOT EXISTS (SELECT 1 FROM asap.StaffUser WHERE NormalizedUserPrincipalName = N'Q1-CLAIMANT@EXAMPLE.ORG')
    INSERT INTO asap.StaffUser (UserPrincipalName, NormalizedUserPrincipalName, DisplayName, NotificationEmail, Role, OrganizationId, IsActive)
    VALUES (N'q1-claimant@example.org', N'Q1-CLAIMANT@EXAMPLE.ORG',
        N'Q1 Synthetic Claimant with a deliberately long staff display name', N'q1-claimant@example.org', N'staff', 2, 1);
DECLARE @q1Claimant bigint = (SELECT Id FROM asap.StaffUser WHERE NormalizedUserPrincipalName = N'Q1-CLAIMANT@EXAMPLE.ORG');
-- I403: a claimed ineligible Pending hold has only Assign; a compact set
-- of Suggestions crosses a page boundary. These rows are read-only scenarios.
-- Native synthetic barcodes identify these fixtures; no retired mapping column.
INSERT INTO asap.TitleRequest
    (LibraryOrganizationId, PatronOrganizationId, Barcode, Email,
     NameFirst, NameLast, LibraryNameSnapshot, Title, Author, AutoHold,
     MaterialFormatId, Status, Notes, CreatedUtc, UpdatedUtc, PatronIdSnapshot,
     ClaimedByStaffUserId, ClaimedByDisplayName, ClaimedAtUtc, ClaimType)
SELECT CASE WHEN n.value = 16 THEN 3 ELSE 2 END, 2,
    CONCAT(N'ACCEPTANCE-I403-', n.value), N'acceptance@example.org', N'Synthetic', N'Actions reader',
    N'Review Library', CONCAT(N'I403 request ', RIGHT(CONCAT(N'0', n.value), 2)), N'Synthetic actions author', 1,
    @book, CASE WHEN n.value = 1 THEN N'pending_hold' ELSE N'suggestion' END,
    N'Acceptance fixture draft baseline', '2026-10-24T12:00:00', '2026-10-24T12:00:00', 40300 + n.value,
    CASE WHEN n.value = 1 THEN @q1Claimant END,
    CASE WHEN n.value = 1 THEN N'Q1 Synthetic Claimant with a deliberately long staff display name' END,
    CASE WHEN n.value = 1 THEN CONVERT(datetime2(7), '2026-10-24T12:00:00') END,
    CASE WHEN n.value = 1 THEN N'manual' END
FROM GENERATE_SERIES(1, 16) n
WHERE NOT EXISTS (SELECT 1 FROM asap.TitleRequest r WHERE r.Barcode = CONCAT(N'ACCEPTANCE-I403-', n.value));

-- Read-only I403 workflow entry/Cancel cases. These fixtures are not added to
-- the runner's mutation allowlist and never invoke a hold provider operation.
INSERT INTO asap.TitleRequest
    (LibraryOrganizationId, PatronOrganizationId, Barcode, Email, NameFirst, NameLast,
     LibraryNameSnapshot, Title, AutoHold, MaterialFormatId, Status, BibId, BibIdStaffVerified,
     Notes, CreatedUtc, UpdatedUtc, PatronIdSnapshot,
     ClaimedByStaffUserId, ClaimedByDisplayName, ClaimedAtUtc, ClaimType)
SELECT 2, 2, N'ACCEPTANCE-I403-' + f.Scenario, N'acceptance@example.org', N'Synthetic', N'Workflow reader',
    N'Review Library', N'I403 workflow ' + f.Scenario, f.AutoHold, @book, f.Status, 940403, 1,
    N'Acceptance fixture draft baseline', @now, @now, 40399,
    @q1Claimant, N'Q1 Synthetic Claimant with a deliberately long staff display name', @now, N'manual'
FROM (VALUES
    (N'catalog-hold', N'outstanding_purchase', 1),
    (N'catalog-close', N'outstanding_purchase', 0),
    (N'pending-ready', N'pending_hold', 1),
    (N'pending-blocked', N'pending_hold', 1),
    (N'placed', N'hold_placed', 1)
) f(Scenario, Status, AutoHold)
WHERE NOT EXISTS (SELECT 1 FROM asap.TitleRequest r WHERE r.Barcode = N'ACCEPTANCE-I403-' + f.Scenario);

INSERT INTO asap.HoldPlacementOperation
    (TitleRequestId, PatronBarcodeSnapshot, BibIdSnapshot, AttemptNumber, State, Phase,
     ExecutionEpoch, RequestStartedUtc)
SELECT r.Id, r.Barcode, 940403, 1, N'operator_required', N'acquired', 1, @now
FROM asap.TitleRequest r
WHERE r.Barcode = N'ACCEPTANCE-I403-pending-blocked'
  AND NOT EXISTS (SELECT 1 FROM asap.HoldPlacementOperation op WHERE op.TitleRequestId = r.Id);

INSERT INTO asap.AdditionalCopyRequest
    (LibraryOrganizationId, LibraryNameSnapshot, BibId, Title, Author, Identifier, Publication,
     MaterialFormatId, FormatSnapshot, Status, Notes, CreatedByDisplayName, CreatedUtc, UpdatedUtc,
     ClaimedByStaffUserId, ClaimedByDisplayName, ClaimedAtUtc, ClaimType, ClosedUtc)
SELECT CASE WHEN n.value = 26 THEN 3 ELSE 2 END,
    CASE WHEN n.value = 26 THEN N'Q1 Synthetic Library with a deliberately long display name for wrapping' ELSE N'Review Library' END,
    942000 + n.value,
    CONCAT(N'Q1 copy ', RIGHT(CONCAT(N'0', n.value), 2), CASE WHEN n.value = 1 THEN
        N' — The atlas of forthcoming stories and an exceptionally long working title for a compact additional copies row' ELSE N'' END),
    CASE WHEN n.value = 2 THEN NULL WHEN n.value = 1 THEN
        N'Synthetic Author with a deliberately long name and several collaborators contributing to this forthcoming anthology'
        ELSE CONCAT(N'Synthetic author ', 27 - n.value) END,
    CONCAT(N'Q1-IDENTIFIER-', RIGHT(CONCAT(N'0', n.value), 2)), CONCAT(N'Q1 publication ', RIGHT(CONCAT(N'0', n.value), 2)),
    CASE WHEN n.value = 2 THEN NULL ELSE @book END, CASE WHEN n.value = 2 THEN NULL ELSE N'Book' END,
    CASE WHEN n.value = 25 THEN N'closed' ELSE N'open' END,
    CASE WHEN n.value = 1 THEN N'Q1 synthetic notes remain available in the existing details view.' ELSE NULL END,
    CASE WHEN n.value = 2 THEN NULL ELSE N'Q1 Synthetic Creator with a deliberately long staff name' END,
    DATEADD(minute, n.value, CONVERT(datetime2(7), '2026-10-02T13:14:00')),
    DATEADD(minute, n.value, CONVERT(datetime2(7), '2026-10-02T13:14:00')),
    CASE WHEN n.value = 1 THEN @q1Claimant ELSE NULL END,
    CASE WHEN n.value = 1 THEN N'Q1 Synthetic Claimant with a deliberately long staff display name' ELSE NULL END,
    CASE WHEN n.value = 1 THEN CONVERT(datetime2(7), '2026-10-02T13:15:00') ELSE NULL END,
    CASE WHEN n.value = 1 THEN N'manual' ELSE NULL END,
    CASE WHEN n.value = 25 THEN CONVERT(datetime2(7), '2026-10-03T13:14:00') ELSE NULL END
FROM GENERATE_SERIES(1, 26) n
WHERE NOT EXISTS (SELECT 1 FROM asap.AdditionalCopyRequest c WHERE c.BibId = 942000 + n.value);
COMMIT;
