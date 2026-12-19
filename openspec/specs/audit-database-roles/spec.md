# audit-database-roles Specification

## Purpose
Defines which database roles the chart and the server use against the audit Postgres, what each may do, how the pruning function keeps the retention bound of the spent-nonce record, how the credentials are provisioned, and how the migrate command grants and checks the privileges. The aim is that no credential held by a long-running workload can make a spent dispatch token or verdict spendable again inside its retention window (GitHub #423).

## Requirements

### Requirement: The server's database role cannot delete, truncate or update a spent nonce
With `postgres.credentials.mode` set to `separate`, the credential that the server Deployment uses for the audit Postgres SHALL belong to a role that holds `INSERT` and `SELECT` on `spent_nonces` and no other privilege on it, whether granted to the role or to `PUBLIC`. That role SHALL be a member of no role at all (a membership that does not inherit but allows `SET ROLE` counts, and so does a membership of a predefined role such as `pg_write_all_data`), SHALL own no database, schema or relation, SHALL NOT be a superuser, and SHALL NOT have the `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS` attribute. The database SHALL refuse a `DELETE`, `TRUNCATE` or `UPDATE` of `spent_nonces` by that role whatever the row's expiry, and the role SHALL NOT be able to grant itself the privilege. The server's spend (the insert that returns the key or no row) and its check of a verdict SHALL work with that role.

#### Scenario: A delete is refused whatever the row
- **WHEN** the server's role runs `DELETE FROM spent_nonces` for all rows, for a row inside its retention window and for a row past it
- **THEN** each statement is refused with SQLSTATE `42501` and no row is removed

#### Scenario: A truncate is refused
- **WHEN** the server's role runs `TRUNCATE spent_nonces`
- **THEN** the statement is refused with SQLSTATE `42501` and every row remains

#### Scenario: A spend and its replay still work
- **WHEN** the server's role inserts a new `nonce_key` with `ON CONFLICT (nonce_key) DO NOTHING RETURNING nonce_key`, and then inserts the same key again
- **THEN** the first statement returns the key and the second returns no row

#### Scenario: The role cannot widen itself
- **WHEN** the server's role runs `GRANT DELETE ON spent_nonces TO` itself, or `DROP TABLE spent_nonces`, or `ALTER TABLE spent_nonces DISABLE ROW LEVEL SECURITY`
- **THEN** no privilege is granted and the table is unchanged

### Requirement: The server's database role cannot delete or truncate the audit rows it writes
With `postgres.credentials.mode` set to `separate`, the server's role SHALL hold `INSERT` and `SELECT` on `resolutions` and `dispatches` and no other privilege on them. It SHALL hold no privilege on `_migrations`.

#### Scenario: The audit write and the audit query still work
- **WHEN** the server's role inserts a `dispatches` row and selects from `resolutions` and `dispatches`
- **THEN** the statements succeed

#### Scenario: The audit trail cannot be erased by the server
- **WHEN** the server's role runs `DELETE FROM dispatches` or `TRUNCATE dispatches`
- **THEN** each is refused with SQLSTATE `42501`

### Requirement: Spent nonces are removed only through a function that keeps the retention bound
The audit database SHALL have a function `public.prune_spent_nonces(integer)`, declared `SECURITY DEFINER`, owned by the role that owns `spent_nonces`, with `search_path` fixed to `pg_catalog, pg_temp` on the function and every object name in its body schema-qualified. It SHALL delete at most the number of rows its argument gives, where an argument below 1 gives 1, above 10 000 gives 10 000 and null gives 1000, and only rows whose `expires_at` is more than 86 460 seconds before the database's `now()`: the longest configurable token lifetime, 86 400 seconds, plus the clock-skew allowance, 60 seconds. No argument SHALL change that bound. It SHALL return the number of rows it deleted. `PUBLIC` SHALL NOT hold `EXECUTE` on it, the server's role SHALL, and the retention role SHALL NOT. The number of seconds in the function SHALL equal `SPENT_NONCE_RETENTION_MS` divided by 1000.

#### Scenario: A row inside the bound is kept
- **WHEN** a row has `expires_at` 86 459 seconds in the past, or in the future, or 10 seconds in the past, and the server's role calls the function with 1000
- **THEN** none of those rows is deleted

#### Scenario: A row past the bound is deleted
- **WHEN** a row has `expires_at` 86 461 seconds in the past and the server's role calls the function with 1000
- **THEN** that row is deleted and the function returns the count of rows it deleted

#### Scenario: An odd argument neither errors nor widens the delete
- **WHEN** the function is called with 0, -5, null or 100 000 000
- **THEN** it returns without an error, deletes no row that is inside the bound, and deletes at most 10 000 rows

#### Scenario: A caller's search path cannot redirect it
- **WHEN** a function named `now` that returns a date far in the future exists in a schema that is first on the calling session's `search_path`, and the server's role calls the function
- **THEN** no row inside the bound is deleted

#### Scenario: Only the server's role may call it
- **WHEN** the retention role, or a role that was granted nothing, calls the function
- **THEN** the call is refused with SQLSTATE `42501`

### Requirement: The server prunes through the function
The server's prune run SHALL call `public.prune_spent_nonces` and SHALL send no other statement that deletes from `spent_nonces`. The cadence, the batch size, the limits, the deadlines and the backlog warning of a prune run SHALL be those of the requirement "Spent nonces are shared by every replica and survive a restart" of the capability `dispatch-confirmation-gate`, unchanged.

#### Scenario: The prune statement
- **WHEN** a prune run starts
- **THEN** each batch is one call of the function with the batch size, and the run stops by the same rules as before

#### Scenario: A prune that cannot run is reported, not fatal
- **WHEN** the function is missing or the call is refused
- **THEN** the run logs the backlog warning with the sanitised error fields and stops, and spends are unaffected

### Requirement: The retention role purges audit rows by age and holds nothing on the spent-nonce record
With `postgres.credentials.mode` set to `separate` and `auditRetention.enabled` true, the credential of the audit-retention CronJob SHALL belong to a role that holds `DELETE` on `resolutions` and `dispatches`, `SELECT` on their `created_at` column only, and no privilege on `spent_nonces`, on `_migrations` or on the pruning function. It SHALL have the same attribute limits as the server's role. The retention worker SHALL NOT apply migrations.

#### Scenario: The purge works
- **WHEN** the worker deletes `resolutions` and `dispatches` rows older than the retention window with that role
- **THEN** the rows are deleted

#### Scenario: The role cannot read the audit text
- **WHEN** that role selects `human_expression` from `resolutions`
- **THEN** the statement is refused with SQLSTATE `42501`

#### Scenario: The role has nothing on the spent-nonce record
- **WHEN** that role reads, deletes from or truncates `spent_nonces`, or calls the pruning function
- **THEN** each is refused with SQLSTATE `42501`

#### Scenario: The worker applies no migration
- **WHEN** the retention worker starts
- **THEN** it runs its two deletes and makes no `CREATE TABLE` statement

### Requirement: The migrate command grants the roles their privileges and checks them before it commits
When `AUDIT_DB_SERVER_ROLE` is set, and `AUDIT_DB_RETENTION_ROLE` too when the retention CronJob renders, the migrate command SHALL, after it has applied the pending migrations, wait for the named roles to exist within the budget of `MIGRATE_DATABASE_WAIT_SECONDS`, and then, in one transaction that first takes an advisory lock, do these in order:
1. check each named role before any grant: it exists, can log in, is not a superuser, has none of the attributes `CREATEROLE`, `CREATEDB`, `REPLICATION` and `BYPASSRLS`, is a member of no role at all, owns no database, schema or relation, and that the connected role has no default privilege on tables that grants anything to `PUBLIC` or to either named role;
2. grant `CONNECT` on the database and `USAGE` on schema `public` to them, revoke every privilege they and `PUBLIC` hold on each table of this release (`spent_nonces`, `resolutions`, `dispatches` and `_migrations`) and, for them, on the pruning function, and grant exactly the privileges of the requirements above;
3. check the privileges now in force: that `public.spent_nonces` exists, that each role holds exactly the privileges it should and none of the others on the tables of this release, that neither role holds any privilege on a table of the code's owner-only list, and that the function is `SECURITY DEFINER`, owned by the connected role, with the fixed `search_path`, and without `EXECUTE` for `PUBLIC`.

The command SHALL commit only when every check passed. When any check fails it SHALL roll the transaction back, so that no grant of that run is in force, exit 1, and name each violated condition by role and object, and it SHALL NOT print a credential. It SHALL NOT grant or revoke any privilege on a table that is not one of those four, whoever owns it. A name that is empty, equal to the other role, equal to the connected role, `PUBLIC`, or beginning `pg_`, and `AUDIT_DB_RETENTION_ROLE` set without `AUDIT_DB_SERVER_ROLE`, SHALL end the command with exit 1 before any change. `AUDIT_DB_SERVER_ROLE` alone means that there is no retention role: the command cannot tell whether the CronJob renders. With neither variable set the command SHALL grant and check nothing: apart from applying the new migration and writing the warning of the requirement "A credential that can delete spent nonces is reported", it SHALL behave as it did before this requirement existed.

#### Scenario: A role that appears after the command started
- **WHEN** the roles do not exist when the command starts and exist 40 seconds later
- **THEN** the command grants the privileges once they exist, checks them and exits 0

#### Scenario: A role that never appears
- **WHEN** a named role does not exist for the whole budget
- **THEN** the command exits 1 within a few seconds after the budget, naming the role and the budget

#### Scenario: A privilege added by hand is removed
- **WHEN** the server's role was granted `DELETE` on `spent_nonces` by hand and the command runs
- **THEN** the privilege is gone afterwards, the command's log names the privilege it removed, and the command exits 0

#### Scenario: A role with too much fails the command before anything is granted
- **WHEN** a named role is a superuser, has `BYPASSRLS`, or is a member of any role (the table owner, an ordinary role, or `pg_write_all_data`)
- **THEN** the command exits 1 and names the role and the condition, and no privilege has been granted by that run

#### Scenario: A default privilege that would hand new tables away fails the command
- **WHEN** the connected role has a default privilege that grants `DELETE` on tables to a named role or to `PUBLIC`
- **THEN** the command exits 1 and names the default privilege, and no privilege has been granted by that run

#### Scenario: A membership that does not inherit still fails
- **WHEN** a named role is a member of a role that holds `DELETE` on `spent_nonces`, with `INHERIT FALSE` and `SET TRUE`, so that the privilege check on the named role alone passes
- **THEN** the command exits 1 and names the membership, and no privilege has been granted by that run

#### Scenario: A failed check leaves nothing granted
- **WHEN** a check of the privileges in force fails after the grants were issued
- **THEN** the transaction is rolled back and no grant of that run is in force, and a rerun after the cause is fixed exits 0

#### Scenario: A failed run after a successful one keeps the earlier grants
- **WHEN** a run has committed its grants, and a later run fails a check (for example the server's role has since become a member of another role)
- **THEN** the later run exits 1 and rolls back, and the privileges of the earlier run are still in force, so the server's spend and the pruning call still work

#### Scenario: Another application's table is left alone
- **WHEN** schema `public` holds a table that is not one of this release's, owned by another role or by the connected role, and `PUBLIC` and a named role hold `SELECT` on it
- **THEN** the command leaves those privileges as they were and exits 0

#### Scenario: Neither variable is set
- **WHEN** neither role variable is set
- **THEN** the command applies the migrations and exits as it did before, without any grant

#### Scenario: A spend in flight is not blocked
- **WHEN** another session holds an open transaction that inserts into `spent_nonces`, sleeps and inserts again, and the command runs its grants
- **THEN** the grants complete without waiting for that session and both of its inserts commit

#### Scenario: Running it twice
- **WHEN** the command runs twice in a row
- **THEN** both runs exit 0 and the privileges after the second are those after the first

### Requirement: The chart gives each workload its own credential and generates none
With `postgres.credentials.mode` set to `separate`, the default, the chart SHALL give the server container the server role and its password Secret, the retention CronJob the retention role and its password Secret, and the migrate Job the owner credential it has today. With `provision` or `single` it SHALL give all three the owner credential, as before this change. The mode SHALL be one of `separate`, `provision` and `single`; a value absent from the stored values of a release upgraded with `--reuse-values` SHALL read as `separate`, and any other value SHALL fail the render with a message that names it. The migrate Job SHALL get `AUDIT_DB_SERVER_ROLE`, and `AUDIT_DB_RETENTION_ROLE` when the CronJob renders, in `separate` and `provision`, and neither in `single`. The chart SHALL render no credential value of its own: no generated password, no `lookup`.

For the bundled cluster the chart SHALL render one `DatabaseRole` for each role, with the role's name, `login` true, every other attribute false, a generated password and no `duration`, and a value `existingSecretName` SHALL fail the render. For an external database, `separate` and `provision` SHALL fail the render when a required `existingSecretName` is missing or a required `user` is empty, naming the value and the setting `mode: single`; a `user` that is absent reads as the default role name, `nlp_ms_server` or `nlp_ms_retention`. A role name SHALL be a lower-case PostgreSQL name that does not begin `pg_` or `cnpg_`, is not `postgres` or `streaming_replica`, and differs from the other role and from the owner. The retention role SHALL be required only when `auditRetention.enabled` is true.

#### Scenario: The default install, bundled
- **WHEN** the chart is rendered with its default values and Postgres enabled
- **THEN** the server container's `POSTGRES_USER` is the server role as a literal and its `POSTGRES_PASSWORD` comes from the server role's generated Secret, the CronJob's from the retention role's, and the migrate Job's from the CNPG application Secret, and two `DatabaseRole` resources render

#### Scenario: An external database without the roles
- **WHEN** the chart is rendered with `postgres.enabled=false`, an external host and no `postgres.credentials.server` values
- **THEN** the render fails with a message that names `postgres.credentials.server.existingSecretName` and `mode: single`

#### Scenario: One credential, chosen by name
- **WHEN** the chart is rendered with `postgres.credentials.mode=single`
- **THEN** all three workloads use the owner credential, no `DatabaseRole` renders and the migrate Job has neither role variable

#### Scenario: Provision changes nothing a workload uses
- **WHEN** the chart is rendered with `postgres.credentials.mode=provision`
- **THEN** all three workloads use the owner credential, the `DatabaseRole` resources render, and the migrate Job has the role variables

#### Scenario: A release upgraded with the values it already had
- **WHEN** the chart is rendered with the stored values of a release that has no `postgres.credentials` and the bundled cluster
- **THEN** the render succeeds as `separate`

#### Scenario: Retention off
- **WHEN** the chart is rendered with `auditRetention.enabled=false`
- **THEN** no retention role, `DatabaseRole` or `AUDIT_DB_RETENTION_ROLE` renders and no retention credential is required

#### Scenario: A role name that cannot work
- **WHEN** a role name is `postgres`, begins `pg_`, equals the other role's name or equals the owner's name
- **THEN** the render fails with a message that names the value

### Requirement: A credential that can delete spent nonces is reported
With `postgres.credentials.mode` set to `single`, `NOTES.txt` and the migrate Job's log SHALL say that the server, the retention job and the migrate job share a credential that can delete spent nonces, and with `provision` that nothing is enforced yet. The server SHALL, once per process after the Postgres store's first successful operation and off the request path, check whether its own role holds `DELETE` or `TRUNCATE` on `spent_nonces`, owns it, or is a member of any role, and if so log one warning that names the role and no credential. That check SHALL NOT refuse, delay or retry any operation.

#### Scenario: The server runs as the owner
- **WHEN** the server's role owns `spent_nonces` and the store completes its first spend
- **THEN** one warning is logged that spent nonces can be deleted by this role, and the spend completes as before

#### Scenario: The server's role is a member of another role
- **WHEN** the server's role is a member of any role, and holds only `INSERT` and `SELECT` on `spent_nonces` itself
- **THEN** one warning is logged, and the spend completes as before

#### Scenario: The server runs as the restricted role
- **WHEN** the server's role holds only `INSERT` and `SELECT` on `spent_nonces`, owns nothing and is a member of no role
- **THEN** no warning is logged
