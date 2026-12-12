## ADDED Requirements

### Requirement: The ingest Job's log carries its decisions and ends with its result
The knowledge-ingest Job worker SHALL log at level INFO, so that the ingest's info and warning
lines (among them a lost version claim, a refused cutover write, a read after a refusal that does
not count as an attempt, standing down, a cutover that lost every attempt, and the completed ingest
with its version) are in the Job's pod
log, and SHALL NOT log debug lines. It SHALL write every log line, of every level, to standard
output, in the order written, before its result line, and SHALL write no log line once the result
line is written, so that the result is the last line of the pod log, which the server reads as the
result. A crash before a result is still reported on standard error, as before.

#### Scenario: An ingest that logs decisions
- **WHEN** an ingest run by the worker logs an info line, a warning and an error, then returns its
  result
- **THEN** standard output holds those three lines in that order followed by the result line, and
  nothing is written to standard error

#### Scenario: A log line after the result
- **WHEN** something logs through the worker's logger after the result line was written
- **THEN** nothing more is written, and the result line stays the last line
