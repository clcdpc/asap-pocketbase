#!/usr/bin/env bash
# Exercise the shipped SQLCMD batch on the non-browser worker's disposable SQL 2022 container.
set -euo pipefail
[[ "${ASAP_CI_SQL_CONTAINER:?}" == asap-sql-* ]]
export SQLCMDPASSWORD="${ASAP_TEST_SQL_SA_PASSWORD:?}"
sql=(docker exec -i -e SQLCMDPASSWORD "$ASAP_CI_SQL_CONTAINER" /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -C -b)
db="AsapDeploymentFixture_$RANDOM$RANDOM"
"${sql[@]}" -Q "CREATE DATABASE [$db]"
server_hex=$("${sql[@]}" -h -1 -W -Q "SET NOCOUNT ON; SELECT CONVERT(varchar(512),CONVERT(varbinary(256),CONVERT(nvarchar(128), SERVERPROPERTY('ServerName'))),2)" | tr -d '[:space:]')
db_hex=$("${sql[@]}" -h -1 -W -d "$db" -Q 'SET NOCOUNT ON; SELECT CONVERT(varchar(512),CONVERT(varbinary(256),DB_NAME()),2)' | tr -d '[:space:]')
check_db() {
  {
    printf ':setvar Role %s\n:setvar Operation %s\n:setvar AllowFresh %s\n:setvar ServerHex %s\n:setvar DatabaseHex %s\n' \
      "$1" "$2" "$3" "$server_hex" "${4:-$db_hex}"
    if [[ -n "${5:-}" ]]; then printf '%s\n' "$5"; fi
    cat scripts/deployment/ProductionDatabase.sql
  } | "${sql[@]}" -d "$db"
}
reject() {
  if check_db "$@"; then echo "Unexpected SQL success for $1/$2/$3" >&2; exit 1; fi
}
check_db AsapDatabase Backup yes
reject AsapDatabase Backup no
reject HangfireDatabase Verify yes
reject AsapDatabase Backup yes 4100
"${sql[@]}" -d "$db" -Q 'CREATE TABLE dbo.ExistingData (id int)'
reject AsapDatabase Backup yes
"${sql[@]}" -d "$db" -Q 'CREATE SCHEMA asap'
"${sql[@]}" -d "$db" -Q 'CREATE TABLE asap.SchemaVersion (Id int, Version int); INSERT asap.SchemaVersion VALUES (1,12)'
reject AsapDatabase Preflight no
"${sql[@]}" -d "$db" -Q 'UPDATE asap.SchemaVersion SET Version=13; ALTER DATABASE CURRENT SET RECOVERY FULL'
check_db AsapDatabase Verify no
check_db AsapDatabase Backup no
"${sql[@]}" -d "$db" -Q "
  IF (SELECT recovery_model_desc FROM sys.databases WHERE database_id=DB_ID()) <> 'FULL' THROW 51000,'Recovery model changed',1;
  IF (SELECT COUNT(*) FROM msdb.dbo.backupset WHERE database_name=DB_NAME() AND type='D' AND is_copy_only=1 AND has_backup_checksums=1) <> 1 THROW 51000,'Expected one verified existing-database backup',1;
  CREATE USER FixtureReader WITHOUT LOGIN; GRANT VIEW DEFINITION TO FixtureReader; GRANT SELECT TO FixtureReader;"
reject AsapDatabase Backup no "$db_hex" "EXECUTE AS USER = 'FixtureReader';"
"${sql[@]}" -d "$db" -Q 'CREATE SCHEMA HangFire'
"${sql[@]}" -d "$db" -Q 'CREATE TABLE HangFire.[Schema] (Version int); INSERT HangFire.[Schema] VALUES (8)'
check_db HangfireDatabase Preflight no
reject HangfireDatabase Verify no
"${sql[@]}" -d "$db" -Q 'UPDATE HangFire.[Schema] SET Version=9'
check_db HangfireDatabase Verify no
