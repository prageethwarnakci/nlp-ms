# audit-migration-database-wait Specification

## Purpose
Defines how the audit migrate command, which the chart runs as a Helm post-install and post-upgrade hook Job, behaves while the audit Postgres is not accepting connections yet. A database that is still starting, on a node that is still pulling its image, must not fail the install, and a database that is wrong or never comes up must still fail it, quickly and with the cause in the log.

## Requirements

### Requirement: The migrate command waits for the database before it applies migrations
Before it applies any migration, the migrate command SHALL check that the database accepts connections, by running a trivial query. While that check fails with an error that means the database is not accepting connections yet, the command SHALL wait and check again, until the check succeeds or the wait budget is used up. When the check succeeds, the command SHALL apply the pending migrations once, as it does today, then, when the audit database roles are configured, grant and check their privileges as the capability `audit-database-roles` requires, and exit 0 when all of that has succeeded. The command SHALL NOT apply a migration before the check has succeeded.

#### Scenario: The database comes up after the command started
- **WHEN** the command starts while connections to the database are refused, and the database accepts connections 90 seconds later
- **THEN** the command applies the pending migrations once the database accepts connections and exits 0, where it exited 1 on the first refused connection

#### Scenario: The database is already up
- **WHEN** the command starts and the database accepts connections
- **THEN** the command applies the pending migrations at once and writes no wait message for the database

#### Scenario: An external Postgres gets the same wait
- **WHEN** the chart is configured with `postgres.external.*` instead of the bundled CNPG cluster, and that server is not reachable yet when the hook starts
- **THEN** the command waits for it in the same way

### Requirement: Only errors that mean the database is not accepting connections yet are waited through
The command SHALL wait for the database only when the check fails with a refused, reset, timed-out or unreachable connection (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`), a host name that does not resolve yet (`ENOTFOUND`, `EAI_AGAIN`), the connection timeout of the connection pool, or a Postgres error that says the server refused a new session: `57P03` (`the database system is starting up`) or `53300` (too many connections). Any other error SHALL end the command with exit status 1 at once, without waiting: an authentication error, a database, or the role the command logs in as, that does not exist, a configuration error, and any error of a migration. A migration that fails SHALL NOT be run again by the command. The only other wait of the command is the one for the configured audit database roles to exist, after the migrations, which the capability `audit-database-roles` requires.

#### Scenario: A database that is starting up is waited for
- **WHEN** the check fails with Postgres error `57P03` three times and then succeeds
- **THEN** the command waits through the three failures and applies the migrations

#### Scenario: A wrong password fails at once
- **WHEN** the check fails with an authentication error (`28P01`)
- **THEN** the command exits 1 at once, with the error in its output, and has waited for nothing

#### Scenario: A missing database fails at once
- **WHEN** the check fails with `3D000` (the database does not exist)
- **THEN** the command exits 1 at once

#### Scenario: A failing migration is not retried
- **WHEN** the database accepts connections and a migration's SQL fails
- **THEN** the command exits 1 after the first failure, the migration is rolled back as it is today, and the command does not wait or run it again

### Requirement: The wait is bounded and its budget is configurable
The wait budget SHALL be the number of seconds in the environment variable `MIGRATE_DATABASE_WAIT_SECONDS`, 240 when it is unset or empty, measured from the first check. A value of 0 SHALL turn the wait for the database off: the command makes no check of its own for the database and behaves towards it as it did before this requirement existed. A value that is not a whole number from 0 to 3600 SHALL end the command with exit status 1 before it connects to the database, and its message SHALL name the variable and the value. The default SHALL be shorter than five minutes, Helm's default `--timeout`, which also bounds a hook Job. Each check SHALL itself be bounded, so that a database that accepts the connection and then does not answer cannot hold the command past its budget: a check that is not answered within 3 seconds of connecting SHALL be cut off, its connection SHALL be closed, and the failure SHALL count as a database that is not accepting connections yet. The wait for the database SHALL end no later than the budget plus 6 seconds. When the budget of that wait is used up, the command SHALL exit 1, and its message SHALL state the budget in seconds and the last connection error. With the audit database roles configured, the wait for them to exist (capability `audit-database-roles`) has the same budget again, measured from its own first check, and a budget of 0 is one check for them. The two waits together can therefore outlast Helm's default `--timeout`.

#### Scenario: The database never comes up
- **WHEN** connections are refused for the whole budget
- **THEN** the command exits 1 within a few seconds after the budget, and its message names the budget and the last error (`ECONNREFUSED`)

#### Scenario: A database that accepts the connection and never answers
- **WHEN** the database accepts the connection, authenticates it, and does not answer the check for the whole budget
- **THEN** each check is cut off after 3 seconds and its connection is closed, each cut-off check is waited through and, when another check follows it, logged with the code `ETIMEDOUT` (the last one, which ends the wait, is named in the final message), and the command exits 1 no later than the budget plus 6 seconds with a message that names the budget and says that the database did not answer

#### Scenario: The wait is turned off
- **WHEN** `MIGRATE_DATABASE_WAIT_SECONDS` is `0` and connections are refused
- **THEN** the command exits 1 on the first refused connection, with the error and stack trace it reported before this change

#### Scenario: A budget that is not a whole number is refused
- **WHEN** `MIGRATE_DATABASE_WAIT_SECONDS` is `abc`, `-1`, `2.5` or `3601`
- **THEN** the command exits 1 before any connection attempt, and its message names `MIGRATE_DATABASE_WAIT_SECONDS` and the value

#### Scenario: The default is inside Helm's default timeout
- **WHEN** `MIGRATE_DATABASE_WAIT_SECONDS` is unset
- **THEN** the budget is 240 seconds

### Requirement: Each wait is visible in the Job's log
Each time the command waits, it SHALL write one line to its standard error, with the number of the check, the seconds waited so far, the budget, the reason, and the error code or Postgres code that caused the wait when the error has one (a connection timeout of the connection pool has none). It SHALL NOT write the connection password. Standard output SHALL stay empty on every failure up to and including the migrations, as the CLI's diagnostics already are. A failure after them, in the wait for the audit database roles or in their checks, SHALL be reported on standard error; standard output then holds the lines already written about the applied migrations.

#### Scenario: A pod that is waiting says why
- **WHEN** the command has waited through three refused connections, and for nothing else
- **THEN** its standard error holds three lines, each with the check number, the seconds waited, the budget and `ECONNREFUSED`, and its standard output is empty

### Requirement: The chart sets the budget on the migrate Job only
The chart SHALL set `MIGRATE_DATABASE_WAIT_SECONDS` on the migrate hook Job's pod to the value `auditRetention.migrate.databaseWaitSeconds`, which is 240 by default. The value SHALL be a whole number from 0 to 3600, and a render with any other value SHALL fail with a message that names the value. When the value is absent, as in the values of a release upgraded with `--reuse-values` from a chart that had no such key, the chart SHALL use 240 and the render SHALL succeed: an upgrade of an existing release is never refused for lack of this value. (A value set to null is removed by Helm and is therefore absent.) The audit-retention CronJob and every other pod SHALL NOT get the variable. The Job SHALL still render when and only when it rendered before this change.

#### Scenario: The default reaches the Job
- **WHEN** the chart is rendered with its default values and Postgres enabled
- **THEN** the migrate Job's container has `MIGRATE_DATABASE_WAIT_SECONDS` set to `240`

#### Scenario: A longer budget for a longer Helm timeout
- **WHEN** the chart is rendered with `auditRetention.migrate.databaseWaitSeconds=600`
- **THEN** the migrate Job's container has `MIGRATE_DATABASE_WAIT_SECONDS` set to `600`

#### Scenario: A value that is not a whole number stops the render
- **WHEN** the chart is rendered with `auditRetention.migrate.databaseWaitSeconds=abc`, `-5`, `4000` or `2.5`
- **THEN** the render fails with a message that names the value

#### Scenario: A release upgraded from a chart without the value still renders
- **WHEN** the chart is rendered with values that have no `auditRetention.migrate` at all (the stored values of a release that `helm upgrade --reuse-values` keeps), or with `auditRetention.migrate.databaseWaitSeconds` set to null, and nothing else in those values stops the render (an external database also needs the credential settings of the capability `audit-database-roles`)
- **THEN** the render succeeds and the migrate Job's container has `MIGRATE_DATABASE_WAIT_SECONDS` set to `240`

#### Scenario: The CronJob does not get the variable
- **WHEN** the chart is rendered with default values and Postgres enabled
- **THEN** the audit-retention CronJob's container has no `MIGRATE_DATABASE_WAIT_SECONDS`
