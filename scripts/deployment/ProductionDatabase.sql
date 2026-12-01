-- The installer supplies only fixed Role/Operation values. Run on the selected
-- user database with the deployment identity, including during initial setup.
SET NOCOUNT ON;
IF CONVERT(varbinary(256), CONVERT(nvarchar(128), SERVERPROPERTY('ServerName'))) <> 0x$(ServerHex)
    OR CONVERT(varbinary(256), DB_NAME()) <> 0x$(DatabaseHex)
    THROW 51000, 'Connected SQL server or database differs from the configured production identity.', 1;
IF DB_ID() <= 4 OR ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION'), 0) <> 1
    THROW 51000, 'Production requires a user database with database-wide metadata visibility.', 1;

DECLARE @fresh bit = CASE WHEN EXISTS (SELECT 1 FROM sys.objects WHERE is_ms_shipped = 0)
    THEN 0 ELSE 1 END;
IF @fresh = 1 AND ('$(AllowFresh)' <> 'yes' OR '$(Operation)' = 'Verify')
    THROW 51000, 'Expected an installed production schema. The database is empty.', 1;

IF @fresh = 0 AND '$(Role)' = 'AsapDatabase'
BEGIN
    IF OBJECT_ID(N'asap.SchemaVersion', N'U') IS NULL
        THROW 51000, 'Nonempty production database has no ASAP schema identity.', 1;
    EXEC(N'IF NOT EXISTS (SELECT 1 FROM asap.SchemaVersion WHERE Id = 1 AND Version = 13)
        THROW 51000, ''Production requires ASAP schema 13.'', 1;');
    IF (SELECT compatibility_level FROM sys.databases WHERE database_id = DB_ID()) <> 160
        THROW 51000, 'Production ASAP requires compatibility level 160.', 1;
END;
IF @fresh = 0 AND '$(Role)' = 'HangfireDatabase'
BEGIN
    IF OBJECT_ID(N'HangFire.Schema', N'U') IS NULL
        THROW 51000, 'Nonempty production database has no Hangfire identity.', 1;
    DECLARE @version int;
    EXEC sys.sp_executesql N'SELECT @v = MAX(Version) FROM HangFire.[Schema]', N'@v int OUTPUT', @v=@version OUTPUT;
    IF ISNULL(@version, 0) NOT BETWEEN 1 AND 9 OR ('$(Operation)' = 'Verify' AND @version <> 9)
        THROW 51000, 'Unexpected production Hangfire schema version.', 1;
END;

IF '$(Operation)' = 'Backup' AND @fresh = 0
BEGIN
    DECLARE @database sysname = DB_NAME();
    DECLARE @file nvarchar(128) = CONCAT('ASAP-deployment-', NEWID(), '.bak');
    BEGIN TRY
        BACKUP DATABASE @database TO DISK = @file WITH COPY_ONLY, CHECKSUM, STOP_ON_ERROR;
        RESTORE VERIFYONLY FROM DISK = @file WITH CHECKSUM, STOP_ON_ERROR;
    END TRY
    BEGIN CATCH
        THROW;
    END CATCH;
    PRINT CONCAT('Verified deployment backup for ', @database, ' in SQL Server backup directory: ', @file);
END;
IF @fresh = 1
    PRINT 'Verified empty initial production database.';
