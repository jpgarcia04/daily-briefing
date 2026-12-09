// @ts-check

/**
 * Local date and time parts in a time zone.
 * @param {Date} date
 * @param {string} timeZone
 */
export function localParts(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * Decides whether a scheduled run should send the daily briefing.
 *
 * The cron runs every hour (in UTC), so one run always lands after the local
 * briefing time in winter and summer, and survives Actions delays.
 * The first run past the briefing time sends; later runs that day skip.
 *
 * @param {object} params
 * @param {Date} params.now
 * @param {string} params.timeZone
 * @param {string} params.briefingTime "HH:MM" local
 * @param {string | null} params.lastBriefing Local date of the last briefing
 * @returns {{ send: boolean, today: string, reason: string }}
 */
export function shouldSendBriefing({ now, timeZone, briefingTime, lastBriefing }) {
  const { date, time } = localParts(now, timeZone);
  if (lastBriefing === date) return { send: false, today: date, reason: `already sent today (${date})` };
  if (time < briefingTime) return { send: false, today: date, reason: `too early (${time} < ${briefingTime})` };
  return { send: true, today: date, reason: `due (${time} >= ${briefingTime})` };
}

/**
 * True inside the local quiet hours [from, to), which may cross midnight.
 * @param {Date} now
 * @param {string} timeZone
 * @param {[string, string]} quietHours "HH:MM" local
 */
export function isQuiet(now, timeZone, [from, to]) {
  const { time } = localParts(now, timeZone);
  return from <= to ? time >= from && time < to : time >= from || time < to;
}
