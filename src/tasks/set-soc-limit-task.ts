import { VICTRON_PORTAL_ID } from "../constants.ts";
import { type Clock, lisbonTime, timeUntilMorning } from "../lisbon-clock.ts";
import type { MqttClient } from "../mqtt-client.ts";
import { Temporal } from "../temporal.ts";
import { finite, kwhToSoc } from "../utils/index.ts";

export function seasonalFloorSoc(instant: Temporal.Instant): number {
  const today = lisbonTime(instant);
  return today.month < 3 ||
    today.month > 10 ||
    (today.month === 10 && today.day >= 15)
    ? 30
    : 10;
}

export function calculateEveningSOC(
  soc: number,
  forecastKwh: number,
  instant: Temporal.Instant,
): number {
  const minTargetSoc = seasonalFloorSoc(instant);
  const energyForecast = forecastKwh * 0.95;
  const maxExpectedConsumption = 20;
  const minExpectedConsumption = 2;
  const maxTargetSoc = 90;
  const lower =
    minTargetSoc - kwhToSoc(energyForecast - maxExpectedConsumption);
  const upper =
    maxTargetSoc - kwhToSoc(energyForecast - minExpectedConsumption);
  return Math.max(
    minTargetSoc,
    Math.min(
      Math.max(soc - 2 * timeUntilMorning(instant).total("hours"), lower),
      upper,
      maxTargetSoc,
    ),
  );
}

export class SetSocLimitTask {
  private readonly topic =
    `W/${VICTRON_PORTAL_ID}/settings/0/Settings/CGwacs/BatteryLife/MinimumSocLimit`;
  private lastMinute: Temporal.Instant;
  private pending:
    | {
        targetDate: Temporal.PlainDate;
        retryUntil: Temporal.Instant;
        retryAt: Temporal.Instant;
        fallbackPublished: boolean;
      }
    | undefined;

  constructor(
    private mqttClient: Pick<MqttClient, "publishJson">,
    private clock: Clock,
    private readSoc: () => number | undefined,
    private readForecast: (
      date: Temporal.PlainDate,
      at: Temporal.Instant,
    ) => number | undefined = () => undefined,
  ) {
    // The constructor does not run missed actions, even within a scheduled minute.
    this.lastMinute = clock().round({
      smallestUnit: "minute",
      roundingMode: "floor",
    });
  }

  public executeInMorning(): Promise<void> {
    return this.mqttClient.publishJson(this.topic, { value: 5 });
  }

  public async executeInEvening(
    targetDate?: Temporal.PlainDate,
    { fallback = false }: { fallback?: boolean } = {},
  ): Promise<boolean> {
    const now = this.clock();
    const rawSoc = this.readSoc();
    const soc = finite(rawSoc) && rawSoc >= 0 && rawSoc <= 100 ? rawSoc : 10;
    const wattHours = this.readForecast(
      targetDate ?? lisbonTime(now).toPlainDate().add({ days: 1 }),
      now,
    );
    if (!finite(wattHours) || wattHours < 0) {
      if (fallback) {
        await this.mqttClient.publishJson(this.topic, {
          value: seasonalFloorSoc(now),
        });
      }
      return false;
    }

    await this.mqttClient.publishJson(this.topic, {
      value: calculateEveningSOC(soc, wattHours / 1000, now),
    });
    return true;
  }

  /** Called each UTC minute; all decisions are made using Lisbon civil time. */
  public async tick(): Promise<void> {
    const instant = this.clock();
    const minute = instant.round({
      smallestUnit: "minute",
      roundingMode: "floor",
    });
    if (Temporal.Instant.compare(minute, this.lastMinute) <= 0) return;
    this.lastMinute = minute;
    const now = lisbonTime(instant);
    if (
      this.pending &&
      Temporal.Instant.compare(minute, this.pending.retryUntil) > 0
    ) {
      this.pending = undefined;
    }
    if (now.hour === 8 && now.minute === 0) await this.executeInMorning();
    if (now.hour === 22 && now.minute === 1) {
      const targetDate = now.toPlainDate().add({ days: 1 });
      this.pending = {
        targetDate,
        retryUntil: targetDate
          .toZonedDateTime({
            timeZone: "Europe/Lisbon",
            plainTime: Temporal.PlainTime.from({ hour: 0, minute: 1 }),
          })
          .toInstant(),
        retryAt: minute,
        fallbackPublished: false,
      };
    }
    if (
      this.pending &&
      Temporal.Instant.compare(minute, this.pending.retryAt) >= 0
    ) {
      this.pending.retryAt = minute.add({ minutes: 5 });
      const shouldFallback = !this.pending.fallbackPublished;
      if (
        await this.executeInEvening(this.pending.targetDate, {
          fallback: shouldFallback,
        })
      ) {
        this.pending = undefined;
      } else if (shouldFallback) {
        this.pending.fallbackPublished = true;
      }
    }
  }
}
