// The words a schedule's cron expression gets. npm run cron:check (also part of `make test`).
import { describeCron } from '../src/pages/schedules/cron'
import { PRESETS } from '../src/pages/schedules/schedules'

let fails = 0
const ok = (c: boolean, what: string) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) fails++ }
const says = (cron: string, want: string) => {
  const got = describeCron(cron)
  ok(got === want, `${JSON.stringify(cron)} → ${got}${got === want ? '' : ` (want ${want})`}`)
}

for (const [cron, want] of [
  ['* * * * *', 'Every minute'],
  ['*/1 * * * *', 'Every minute'],
  ['*/15 * * * *', 'Every 15 minutes'],
  ['0,30 * * * *', 'Every 30 minutes'],
  ['0 * * * *', 'Every hour'],
  ['5 * * * *', 'Every hour at :05'],
  ['0 */2 * * *', 'Every 2 hours'],
  ['30 */6 * * *', 'Every 6 hours at :30'],
  ['0 8-18/2 * * *', 'Every 2 hours from 08:00 to 18:00'],
  ['0 */5 * * *', 'Every 5 hours from 00:00 to 20:00'],
  ['0 9-17 * * 1-5', 'Weekdays, every hour from 09:00 to 17:00'],
  ['*/15 9-17 * * 1-5', 'Weekdays, every 15 minutes from 09:00 to 17:45'],
  ['5/15 9 * * *', 'Every 15 minutes from 09:05 to 09:50'],
  ['0 * * * 1', 'Mondays, every hour'],
  ['0 0 * * *', 'Every day at 00:00'],
  ['45 23 * * *', 'Every day at 23:45'],
  ['0 9,17 * * *', 'Every day at 09:00 and 17:00'],
  ['0 */12 * * *', 'Every day at 00:00 and 12:00'],
  ['0 */8 * * *', 'Every 8 hours'],
  ['0 8,12,16 * * *', 'Every day at 08:00, 12:00 and 16:00'],
  ['15,45 9 * * *', 'Every day at 09:15 and 09:45'],
  ['  0   9 * * 1-5 ', 'Weekdays at 09:00'],
  ['0 9 * * MON-FRI', 'Weekdays at 09:00'],
  ['0 9 * * 1', 'Mondays at 09:00'],
  ['30 8 * * 1,3,5', 'Mon, Wed and Fri at 08:30'],
  ['30 7 * * 0,6', 'Weekends at 07:30'],
  ['30 7 * * sun,fri', 'Fri and Sun at 07:30'],
  ['0 9 * * 0-6', 'Every day at 09:00'],
  ['0 9 1 * *', 'Monthly on the 1st at 09:00'],
  ['0 9 1 * ?', 'Monthly on the 1st at 09:00'],
  ['0 9 2,3,11,22,23 * *', 'Monthly on the 2nd, 3rd, 11th, 22nd and 23rd at 09:00'],
  ['0 6 1 1 *', 'Yearly on Jan 1 at 06:00'],
  ['0 6 1,15 dec *', 'Yearly on Dec 1 and 15 at 06:00'],
  ['0 9 1 */3 *', 'Quarterly on the 1st at 09:00'],
  ['0 9 1 1,4,7,10 *', 'Quarterly on the 1st at 09:00'],
  ['0 6 15 1,3 *', 'Jan and Mar on the 15th at 06:00'],
  ['0 9 * 1 *', 'Every day in Jan at 09:00'],
  ['0 9 * 6-8 1-5', 'Weekdays in Jun, Jul and Aug at 09:00'],
  ['0 * * 1 *', 'Every day in Jan, every hour'],
]) says(cron, want)

// No words, so the expression as typed.
for (const raw of [
  '*/7 * * * *', // :56 and then :00, not every 7 minutes
  '0 9 1 * 1', // the 1st OR a Monday
  '0 9 1-31 * 1', // every day: without a star the two day fields add up
  '0 9 */2 * 1', // the same: a step takes the star away
  '0 9 */2 * *', // sixteen dates
  '0 9 31 1,4,7,10 *', // April has no 31st
  '0 9 29 2 *', // leap years only
  '0 9 30 2 *', // never
  '0 9 * * 7', // kagent's weekdays are 0-6
  '0 24 * * *', '60 9 * * *', '0 9 0 * *', '0 9 * 13 *', '0 17-9 * * *', '*/0 * * * *', '1-2-3 * * * *', '1/2/3 * * * *',
  '0 9 * * *  *', '0 9 * *', '@daily', 'TZ=UTC 0 9 * *', '0 9 * * Monday', '0 9 * * 1,', '-1 * * * *', '1.5 * * * *', 'x', '',
]) says(raw, raw)

for (const p of PRESETS) ok(describeCron(p.cron) !== p.cron, `the preset ${p.label} has words (${describeCron(p.cron)})`)

if (fails) { console.error(`${fails} failed`); process.exit(1) }
console.log('all passed')
