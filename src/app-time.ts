import { Temporal } from "./temporal.ts";

export type Clock = () => Temporal.Instant;

export const APP_TIME_ZONE = "Europe/Lisbon";
export const NIGHT_START = Temporal.PlainTime.from({ hour: 22, minute: 0 });
export const NIGHT_END = Temporal.PlainTime.from({ hour: 8, minute: 0 });

export function systemClock(): Temporal.Instant {
  return Temporal.Now.instant();
}

export function appTime(instant: Temporal.Instant): Temporal.ZonedDateTime {
  return instant.toZonedDateTimeISO(APP_TIME_ZONE);
}

export function isNight(time: Temporal.Instant | Temporal.PlainTime): boolean {
  const timeOfDay =
    time instanceof Temporal.Instant ? appTime(time).toPlainTime() : time;
  if (Temporal.PlainTime.compare(NIGHT_START, NIGHT_END) > 0) {
    return (
      Temporal.PlainTime.compare(timeOfDay, NIGHT_START) >= 0 ||
      Temporal.PlainTime.compare(timeOfDay, NIGHT_END) < 0
    );
  }
  return (
    Temporal.PlainTime.compare(timeOfDay, NIGHT_START) >= 0 &&
    Temporal.PlainTime.compare(timeOfDay, NIGHT_END) < 0
  );
}

export function timeUntilMorning(instant: Temporal.Instant): Temporal.Duration {
  const local = appTime(instant);
  let morning = local.withPlainTime(NIGHT_END);
  if (Temporal.ZonedDateTime.compare(morning, local) <= 0) {
    morning = morning.add({ days: 1 });
  }
  return instant.until(morning.toInstant()).round({
    largestUnit: "hours",
    smallestUnit: "hours",
    roundingMode: "ceil",
  });
}
