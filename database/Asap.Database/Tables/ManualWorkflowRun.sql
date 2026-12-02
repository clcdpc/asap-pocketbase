CREATE TABLE [asap].[ManualWorkflowRun]
(
    [OperationId] uniqueidentifier NOT NULL CONSTRAINT [PK_ManualWorkflowRun] PRIMARY KEY,
    [StaffUserId] bigint NOT NULL REFERENCES [asap].[StaffUser]([Id]),
    [TenantId] uniqueidentifier NOT NULL,
    [AuthenticationEmail] nvarchar(320) NOT NULL,
    [OrganizationId] int NOT NULL REFERENCES [asap].[Organization]([Id]),
    [JobId] nvarchar(100) NULL,
    [ReservedUtc] datetime2(7) NOT NULL DEFAULT (SYSUTCDATETIME()),
    [StartedUtc] datetime2(7) NULL
);
GO
