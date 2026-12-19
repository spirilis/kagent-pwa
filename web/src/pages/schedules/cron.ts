// A cron expression in plain words, read the way kagent's scheduler reads it (robfig/cron's ParseStandard, five
// fields). The rule: words only when they say exactly when it runs; otherwise the expression itself. So what
// kagent would refuse (weekday 7, 30 February) and what has no short wording stay as typed.

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** Days in each month of a year that is not a leap year. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
/** A longer list than this is no easier to read than the expression. */
const MAX_LIST = 5
/** This many times are listed even when they are evenly spaced. */
const FEW = 3

type Field = {
  /** What the field matches, in order. */
  values: number[]
  /** It matches everything. */
  all: boolean
  /** Written with a star: only then does a day field leave the choice of days to the other one. */
  star: boolean
}

/** One field: lists, ranges and steps of numbers or three-letter names. Undefined if kagent would refuse it. */
function readField(text: string, min: number, max: number, names: string[] = []): Field | undefined {
  const value = (s: string) => {
    const named = names.findIndex((n) => n.slice(0, 3).toLowerCase() === s.toLowerCase())
    if (named >= 0) return named + min
    return /^\d+$/.test(s) ? Number(s) : NaN
  }
  const found = new Set<number>()
  let star = false
  for (const part of text.split(',')) {
    const [range, stepText, ...moreSteps] = part.split('/')
    const step = stepText === undefined ? 1 : /^\d{1,9}$/.test(stepText) ? Number(stepText) : 0
    if (moreSteps.length || step < 1) return undefined
    let from = min
    let to = max
    if (range === '*' || range === '?') {
      if (step === 1) star = true
    } else {
      const [a, b, ...moreEnds] = range.split('-')
      if (moreEnds.length) return undefined
      from = value(a)
      // "5/15" means from 5 to the end, every 15.
      to = b !== undefined ? value(b) : stepText !== undefined ? max : from
    }
    if (!(from >= min && to <= max && from <= to)) return undefined
    for (let n = from; n <= to; n += step) found.add(n)
  }
  const values = [...found].sort((a, b) => a - b)
  return { values, all: values.length === max - min + 1, star }
}

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (hour: number, minute: number) => `${pad(hour)}:${pad(minute)}`
const every = (n: number, unit: string) => (n === 1 ? `every ${unit}` : `every ${n} ${unit}s`)
const join = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`)

function ordinal(n: number) {
  const teen = n >= 11 && n <= 13
  return `${n}${teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
}

/** The gap between values that are evenly spaced, else undefined. */
function gap(values: number[]) {
  const step = values[1] - values[0]
  return values.every((v, i) => i === 0 || v - values[i - 1] === step) ? step : undefined
}

/** When in the day: at given times, or every so often (perhaps only between two times). */
function timeWords(minutes: Field, hours: Field): { at?: string; every?: string } | undefined {
  const m = minutes.values
  const h = hours.values
  const span = `from ${clock(h[0], m[0])} to ${clock(h.at(-1)!, m.at(-1)!)}`
  if (m.length === 1) {
    // "Every hour" is on the hour; any other minute is said.
    const past = m[0] ? ` at :${pad(m[0])}` : ''
    if (hours.all) return { every: `every hour${past}` }
    const step = h.length > 2 ? gap(h) : undefined
    // The whole day round: the same gap over midnight.
    const round = step !== undefined && h[0] === 0 && step * h.length === 24
    if (step && (round || h.length > FEW)) {
      return { every: `${every(step, 'hour')}${round ? past : ` ${span}`}` }
    }
  } else {
    // The same gap from one hour to the next, or it is not "every n minutes" (*/7 runs at :56 and then :00).
    const step = gap(m)
    const round = step !== undefined && step * m.length === 60
    if (round && hours.all && m[0] === 0) return { every: every(step, 'minute') }
    if (round && !hours.all && m.length * h.length > FEW && (h.length === 1 || gap(h) === 1)) return { every: `${every(step, 'minute')} ${span}` }
  }
  const times = h.flatMap((hour) => m.map((minute) => clock(hour, minute)))
  return times.length <= MAX_LIST ? { at: join(times) } : undefined
}

/** Plain words for when a cron expression runs; the expression itself where there are none. */
export function describeCron(expr: string): string {
  return words(expr) ?? expr
}

function words(expr: string): string | undefined {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) return undefined
  const minutes = readField(f[0], 0, 59)
  const hours = readField(f[1], 0, 23)
  const dates = readField(f[2], 1, 31)
  const months = readField(f[3], 1, 12, MONTHS)
  const weekdays = readField(f[4], 0, 6, DAYS)
  if (!minutes || !hours || !dates || !months || !weekdays) return undefined
  // With neither day field a star, cron runs on days that match either one: no short words for that.
  if (!dates.star && !weekdays.star) return undefined
  const time = timeWords(minutes, hours)
  if (!time) return undefined

  const monthNames = months.values.map((m) => MONTHS[m - 1])
  const inMonths = months.all ? '' : ` in ${join(monthNames)}`
  let days: string
  if (!dates.all) {
    if (dates.values.length > MAX_LIST) return undefined
    const onThe = `on the ${join(dates.values.map(ordinal))}`
    // Named months must all have those days, or it would not run in some of them ("Monthly on the 31st" is
    // usual for the months that have one).
    const last = dates.values.at(-1)!
    if (!months.all && months.values.some((m) => last > MONTH_DAYS[m - 1])) return undefined
    if (months.all) days = `Monthly ${onThe}`
    else if (months.values.length === 1) days = `Yearly on ${monthNames[0]} ${join(dates.values.map(String))}`
    else if (months.values.join() === '1,4,7,10') days = `Quarterly ${onThe}`
    else if (months.values.length <= MAX_LIST) days = `${join(monthNames)} ${onThe}`
    else return undefined
  } else {
    if (!months.all && months.values.length > MAX_LIST) return undefined
    days = `${weekdayWords(weekdays)}${inMonths}`
  }
  if (time.at) return `${days} at ${time.at}`
  return days === 'Every day' ? `E${time.every!.slice(1)}` : `${days}, ${time.every}`
}

function weekdayWords(weekdays: Field) {
  if (weekdays.all) return 'Every day'
  const on = weekdays.values
  if (on.join() === '1,2,3,4,5') return 'Weekdays'
  if (on.join() === '0,6') return 'Weekends'
  if (on.length === 1) return `${DAYS[on[0]]}s`
  // Monday first, so Sunday ends a list that holds it.
  const ordered = [...on].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
  return join(ordered.map((d) => DAYS[d].slice(0, 3)))
}
