#!/usr/bin/env node
'use strict';

const { loadConfig } = require('./config');
const { DAY_INDEX, formatDisplayDate, parseIsoDate, resolveTargetDates } = require('./dates');
const { OutingService } = require('./service');

const COMMANDS = new Set([
  'run',
  'date',
  'apply',
  'approve',
  'reject',
  'list',
  'cancel',
  'whoami',
  'help',
]);

function printHelp() {
  console.log(`camu-outing — Automated Camu gate pass (outing) & parent approval CLI

Usage:
  node src/cli.js [command] [options]
  node src/cli.js [start_day] [end_day] [options]   (defaults to "run" monday..sunday)

Commands:
  run [start_day] [end_day]      Apply gate passes and parent-approve them (default: monday..sunday)
  date <YYYY-MM-DD>              Apply and parent-approve a single specific date (for testing)
  apply [start_day] [end_day]    Apply gate passes only via parent account
  approve [start_day] [end_day]  Parent-approve pending gate passes (all pending if omitted)
  reject --id <passId> [...]     Parent-reject specific gate pass(es)
  list                           List gate passes for the linked student
  cancel                         Cancel gate pass(es) by --id or date range
  whoami                         Verify parent login and show minimal account/student IDs
  help                           Show this help message

Date & time options:
  --date <YYYY-MM-DD>            Target date (repeatable)
  --dates <d1,d2,...>            Comma-separated target dates
  --today                        Target today (campus timezone)
  --tomorrow                     Target tomorrow (campus timezone)
  --next-week                    Shift weekday range to next week
  --include-past                 Include dates earlier than today in weekday ranges
  --from <HH:MM>                 Outing start time (default from env or 06:00)
  --to <HH:MM>                   Outing end time (default from env or 21:00)
  --reason "<text>"              Gate pass reason (default from env or "Outing")
  --pass-type <id>               Override gate pass type ID

Filter & execution options:
  --id <passId>                  Gate pass _id (repeatable or comma-separated)
  --pending                      With "list": show only passes pending parent approval
  --limit <N>                    With "list": show at most N passes
  --dry-run                      Preview planned actions without network/write calls
  --json                         Output machine-readable JSON
  -h, --help                     Show this help message

Examples:
  node src/cli.js
  node src/cli.js --next-week
  node src/cli.js date 2026-12-20
  node src/cli.js date 2026-12-20 --dry-run
  node src/cli.js apply --tomorrow --from 08:00 --to 20:00 --reason "City visit"
  node src/cli.js approve
  node src/cli.js list --pending
  node src/cli.js cancel --date 2026-12-20
`);
}

function takeValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return argv[index + 1];
}

function parseCliArgs(argv) {
  const tokens = [...argv];
  let command = null;

  if (tokens.length === 0) {
    command = 'run';
  } else if (tokens[0] === '-h' || tokens[0] === '--help') {
    return { command: 'help', positionals: [], flags: {} };
  } else if (COMMANDS.has(tokens[0].toLowerCase())) {
    command = tokens.shift().toLowerCase();
  } else {
    command = 'run';
  }

  const positionals = [];
  const flags = {
    dates: [],
    ids: [],
    today: false,
    tomorrow: false,
    nextWeek: false,
    includePast: false,
    pending: false,
    dryRun: false,
    json: false,
    fromTime: null,
    toTime: null,
    reason: null,
    passTypeId: null,
    limit: null,
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '-h' || token === '--help') {
      return { command: 'help', positionals: [], flags };
    }
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx !== -1 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx !== -1 ? token.slice(eqIdx + 1) : null;
    const nextVal = () => (inlineVal !== null ? inlineVal : takeValue(tokens, i++, flag));

    switch (flag) {
      case '--date':
      case '--dates': {
        const val = nextVal();
        for (const part of val.split(',')) {
          if (part.trim()) flags.dates.push(part.trim());
        }
        break;
      }
      case '--id': {
        const val = nextVal();
        for (const part of val.split(',')) {
          if (part.trim()) flags.ids.push(part.trim());
        }
        break;
      }
      case '--today':
        flags.today = true;
        break;
      case '--tomorrow':
        flags.tomorrow = true;
        break;
      case '--next-week':
        flags.nextWeek = true;
        break;
      case '--include-past':
        flags.includePast = true;
        break;
      case '--from':
        flags.fromTime = nextVal();
        break;
      case '--to':
        flags.toTime = nextVal();
        break;
      case '--reason':
        flags.reason = nextVal();
        break;
      case '--pass-type':
        flags.passTypeId = nextVal();
        break;
      case '--pending':
        flags.pending = true;
        break;
      case '--limit': {
        const rawLimit = nextVal();
        const parsed = Number.parseInt(rawLimit, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid --limit value "${rawLimit}": expected a positive integer`);
        }
        flags.limit = parsed;
        break;
      }
      case '--dry-run':
        flags.dryRun = true;
        break;
      case '--json':
        flags.json = true;
        break;
      default:
        throw new Error(`Unknown option "${flag}". Run with --help to see supported options.`);
    }
  }

  return { command, positionals, flags };
}

function hasExplicitDateScope(positionals, flags) {
  return (
    positionals.length > 0 ||
    flags.dates.length > 0 ||
    flags.today ||
    flags.tomorrow ||
    flags.nextWeek
  );
}

function resolveDatesFromCli(positionals, flags, config) {
  if (positionals.length > 2) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(2).join(' ')}`);
  }
  const [startDay, endDay] = positionals;
  if (startDay && DAY_INDEX[startDay.toLowerCase()] === undefined) {
    throw new Error(`Unknown day or command "${startDay}". Run with --help for usage.`);
  }
  if (endDay && DAY_INDEX[endDay.toLowerCase()] === undefined) {
    throw new Error(`Unknown end day "${endDay}". Run with --help for usage.`);
  }

  return resolveTargetDates({
    dates: flags.dates.length > 0 ? flags.dates : undefined,
    today: flags.today,
    tomorrow: flags.tomorrow,
    startDay: startDay || undefined,
    endDay: endDay || undefined,
    defaultStartDay: config.defaultStartDay,
    defaultEndDay: config.defaultEndDay,
    nextWeek: flags.nextWeek,
    includePast: flags.includePast,
    timezoneOffset: config.timezoneOffset,
  });
}

function tagForOutcome(outcome) {
  switch (outcome) {
    case 'created':
      return '[CREATED]';
    case 'duplicate':
      return '[EXISTS]';
    case 'approved':
      return '[APPROVED]';
    case 'rejected':
      return '[REJECTED]';
    case 'already_set':
      return '[ALREADY_APPROVED]';
    case 'cancelled':
      return '[CANCELLED]';
    case 'dry_run':
      return '[DRY-RUN]';
    default:
      return '[FAILED]';
  }
}

function printApplyItems(result) {
  const label = result.dryRun
    ? 'Planned gate pass applications'
    : `Gate pass applications (passTy=${result.passTypeId}, source=${result.passTypeSource})`;
  console.log(label);
  for (const item of result.items) {
    const tag = tagForOutcome(item.outcome);
    const dateLabel = formatDisplayDate(item.date);
    const detail = item.outcome === 'dry_run'
      ? `${item.frdt} -> ${item.todt} (${item.reason})`
      : `${item.code}: ${item.message}`;
    console.log(`  ${tag} ${dateLabel} — ${detail}`);
  }
}

function printApproveItems(result) {
  if (result.dryRun) {
    const scope = result.scope?.passIds
      ? `ids=${result.scope.passIds.join(',')}`
      : result.scope?.dates
        ? `dates=${result.scope.dates.join(',')}`
        : 'all pending passes';
    console.log(`Planned parent ${result.action.toLowerCase()} (${scope})`);
    return;
  }

  console.log(`Parent ${result.action.toLowerCase()} results`);
  if (result.items.length === 0) {
    console.log('  No matching pending gate passes found.');
    return;
  }
  for (const item of result.items) {
    const tag = tagForOutcome(item.outcome);
    const dateText = item.date ? `${formatDisplayDate(item.date)} ` : '';
    console.log(`  ${tag} ${dateText}(${item.passId}) — ${item.code}: ${item.message}`);
  }
  if (result.action === 'Approve' && result.items.some((i) => i.outcome === 'approved' || i.outcome === 'already_set')) {
    console.log('  Note: Warden/staff approval (stfAp) remains with campus staff.');
  }
}

async function main(argv = process.argv.slice(2)) {
  const { command, positionals, flags } = parseCliArgs(argv);

  if (command === 'help') {
    printHelp();
    return 0;
  }

  const config = loadConfig();
  const service = new OutingService({ config });

  if (command === 'whoami') {
    const result = await service.whoami();
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Mode: ${result.mode}`);
      for (const acc of result.accounts) {
        const stu = acc.student ? `${acc.student.stuId} (${acc.student.perNm || 'unnamed'})` : 'none';
        console.log(
          `  [${acc.role}] loginId=${acc.loginId} valid=${acc.sessionValid} student=${stu}`,
        );
      }
    }
    return 0;
  }

  if (command === 'list') {
    const result = await service.list({ pendingOnly: flags.pending, limit: flags.limit });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Gate passes for ${result.student.perNm || result.student.stuId} (${result.total}):`);
      if (result.passes.length === 0) {
        console.log('  None found.');
      } else {
        for (const p of result.passes) {
          const pendingMark = p.pendingParentApproval ? 'pending-parent' : 'parent-done';
          console.log(
            `  ${p.id} | ${p.date || '?'} | ${p.status || '?'} | ${pendingMark} | ${p.frdt || ''} -> ${p.todt || ''} | ${p.rson}`,
          );
        }
      }
    }
    return 0;
  }

  if (command === 'date') {
    const rawCandidates = [...positionals, ...flags.dates];
    if (rawCandidates.length !== 1) {
      throw new Error(
        'Usage: node src/cli.js date <YYYY-MM-DD> [--from HH:MM] [--to HH:MM] [--reason "..."] [--dry-run] [--json]',
      );
    }

    const { isoDate } = parseIsoDate(rawCandidates[0]);
    const result = await service.run({
      dates: [isoDate],
      fromTime: flags.fromTime || config.fromTime,
      toTime: flags.toTime || config.toTime,
      reason: flags.reason ?? config.reason,
      passTypeId: flags.passTypeId || config.passTypeId,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      console.log(JSON.stringify({ ...result, skippedPastDates: [] }, null, 2));
    } else {
      printApplyItems(result.apply);
      console.log('');
      printApproveItems(result.approve);
    }
    return result.ok ? 0 : 1;
  }

  if (command === 'apply' || command === 'run') {
    const { dates, skippedPastDates } = resolveDatesFromCli(positionals, flags, config);

    if (dates.length === 0) {
      const payload = {
        dryRun: flags.dryRun,
        ok: true,
        skippedPastDates,
        message: 'All dates in the selected range are already in the past',
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `No upcoming dates in range (skipped past: ${skippedPastDates.join(', ')}). Use --next-week or --include-past.`,
        );
      }
      return 0;
    }

    if (!flags.json && skippedPastDates.length > 0) {
      console.log(`Skipping past date(s): ${skippedPastDates.join(', ')}`);
    }

    const opts = {
      dates,
      fromTime: flags.fromTime || config.fromTime,
      toTime: flags.toTime || config.toTime,
      reason: flags.reason ?? config.reason,
      passTypeId: flags.passTypeId || config.passTypeId,
      dryRun: flags.dryRun,
    };

    const result = command === 'apply' ? await service.apply(opts) : await service.run(opts);
    if (flags.json) {
      console.log(JSON.stringify({ ...result, skippedPastDates }, null, 2));
    } else if (command === 'apply') {
      printApplyItems(result);
    } else {
      printApplyItems(result.apply);
      console.log('');
      printApproveItems(result.approve);
    }
    return result.ok ? 0 : 1;
  }

  if (command === 'approve' || command === 'reject') {
    const action = command === 'reject' ? 'Reject' : 'Approve';
    if (command === 'reject' && flags.ids.length === 0 && !hasExplicitDateScope(positionals, flags)) {
      throw new Error('Specify --id <passId> (or a date range) when rejecting gate passes');
    }

    let dates = null;
    if (flags.ids.length === 0 && hasExplicitDateScope(positionals, flags)) {
      const resolved = resolveDatesFromCli(positionals, flags, config);
      dates = resolved.dates;
    }

    const result = await service.approve({
      dates,
      passIds: flags.ids.length > 0 ? flags.ids : null,
      action,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printApproveItems(result);
    }
    return result.ok ? 0 : 1;
  }

  if (command === 'cancel') {
    let dates = null;
    if (flags.ids.length === 0) {
      if (!hasExplicitDateScope(positionals, flags)) {
        throw new Error('Specify --id <passId> or a date/--date/weekday range to cancel');
      }
      const resolved = resolveDatesFromCli(positionals, { ...flags, includePast: true }, config);
      dates = resolved.dates;
    }

    const result = await service.cancel({
      passIds: flags.ids.length > 0 ? flags.ids : null,
      dates,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.dryRun) {
      console.log('Planned cancellation', result.scope);
    } else {
      console.log('Cancellation results');
      if (result.items.length === 0) {
        console.log('  No matching active gate passes found.');
      } else {
        for (const item of result.items) {
          const tag = tagForOutcome(item.outcome);
          const dateText = item.date ? `${formatDisplayDate(item.date)} ` : '';
          console.log(`  ${tag} ${dateText}(${item.passId}) — ${item.code}: ${item.message}`);
        }
      }
    }
    return result.ok ? 0 : 1;
  }

  throw new Error(`Unhandled command "${command}"`);
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      if (process.argv.includes('--json')) {
        console.error(
          JSON.stringify(
            {
              ok: false,
              error: {
                name: err?.name || 'Error',
                code: err?.code || null,
                message: err?.message || String(err),
              },
            },
            null,
            2,
          ),
        );
      } else {
        console.error(`Error: ${err?.message || String(err)}`);
      }
      process.exitCode = 1;
    });
}

module.exports = {
  main,
  parseCliArgs,
};
