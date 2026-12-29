export const jobHelp = `cocell job create (--at TIME | --cron EXPR [--timezone TZ]) [--name NAME] [--timeout DURATION] [--json] DEVICE/PROJECT -- COMMAND [ARG ...]
cocell job list [--json]
cocell job get JOB_ID [--json]
cocell job logs JOB_ID [--run RUN_ID]
cocell job cancel JOB_ID
cocell job tick

Jobs run through the local Connector. Creating the first job registers a minute timer in the current user's Linux crontab. Tick also checks due jobs on demand.
--at accepts an RFC 3339 timestamp with an explicit offset. --cron accepts five fields and uses the local time zone unless --timezone is supplied.
--timeout accepts seconds, or an integer with s, m or h. Defaults to 30m. Jobs have no interactive input.
Cancel stops future runs. Logs shows output from the latest finished run by default.`;
