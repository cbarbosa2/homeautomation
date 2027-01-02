import { VICTRON_PORTAL_ID } from "../constants.ts";
import {
  APP_TIME_ZONE,
  appTime,
  type Clock,
  NIGHT_END,
  NIGHT_START,
  timeUntilMorning,
} from "../app-time.ts";
import type { MqttClient } from "../mqtt-client.ts";
import { Temporal } from "../temporal.ts";
import { finite, kwhToSoc } from "../utils/index.ts";

const EVENING_SOC_ADJUSTMENT_TIME = NIGHT_START.add({ minutes: 1 });
const NORMAL_RETRY_END = Temporal.PlainTime.from({ hour: 0, minute: 1 });
const POST_MIDNIGHT_RETRY_END = NIGHT_END.subtract({ minutes: 1 });

function toTargetInstant(
  targetDate: Temporal.PlainDate,
  plainTime: Temporal.PlainTime,
): Temporal.Instant {
  return targetDate
    .toZonedDateTime({ timeZone: APP_TIME_ZONE, plainTime })
    .toInstant();
}

function floorToMinute(instant: Temporal.Instant): Temporal.Instant {
  return instant.round({ smallestUnit: "minute", roundingMode: "floor" });
}

export function seasonalFloorSoc(instant: Temporal.Instant): number {
  const today = appTime(instant);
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
  const minimumOvernightSoc = Math.max(
    soc - 2 * timeUntilMorning(instant).total("hours"),
    lower,
  );
  const cappedTargetSoc = Math.min(minimumOvernightSoc, upper, maxTargetSoc);
  return Math.max(minTargetSoc, cappedTargetSoc);
}

export interface FullChargeTargetStatus {
  enabled: boolean;
  active: boolean;
}

function isOvernightSocWindow(instant: Temporal.Instant): boolean {
  const timeOfDay = appTime(instant).toPlainTime();
  return (
    Temporal.PlainTime.compare(timeOfDay, EVENING_SOC_ADJUSTMENT_TIME) >= 0 ||
    Temporal.PlainTime.compare(timeOfDay, NIGHT_END) < 0
  );
}

function overnightTargetDate(instant: Temporal.Instant): Temporal.PlainDate {
  const local = appTime(instant);
  return Temporal.PlainTime.compare(local.toPlainTime(), NIGHT_START) >= 0
    ? local.toPlainDate().add({ days: 1 })
    : local.toPlainDate();
}

export class SetSocLimitTask {
  private readonly topic =
    `W/${VICTRON_PORTAL_ID}/settings/0/Settings/CGwacs/BatteryLife/MinimumSocLimit`;
  private lastMinute: Temporal.Instant;
  private targetFullCharge = false;
  private fullChargeActive:
    | {
        targetDate: Temporal.PlainDate;
        published: boolean;
      }
    | undefined;
  private pending:
    | {
        targetDate: Temporal.PlainDate;
        retryUntil: Temporal.Instant;
        retryAt: Temporal.Instant;
        fallbackPublished: boolean;
        stopAfterFallback: boolean;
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
    this.lastMinute = floorToMinute(clock());
  }

  public getFullChargeTargetStatus(): FullChargeTargetStatus {
    return {
      enabled: this.targetFullCharge,
      active: this.fullChargeActive !== undefined,
    };
  }

  public async setTargetFullCharge(
    enabled: boolean,
  ): Promise<FullChargeTargetStatus> {
    if (enabled) {
      return await this.enableTargetFullCharge();
    }
    return await this.disableTargetFullCharge();
  }

  private async enableTargetFullCharge(): Promise<FullChargeTargetStatus> {
    if (this.targetFullCharge) {
      return this.getFullChargeTargetStatus();
    }

    const now = this.clock();
    if (!isOvernightSocWindow(now)) {
      this.targetFullCharge = true;
      return this.getFullChargeTargetStatus();
    }

    const targetDate = overnightTargetDate(now);
    const minute = floorToMinute(now);
    if (this.isAtFullSoc()) {
      this.releaseFullChargeToEvening(targetDate, minute, true);
      await this.processPending(minute);
      return this.getFullChargeTargetStatus();
    }

    await this.publishFullChargeLimit();
    this.pending = undefined;
    this.targetFullCharge = true;
    this.fullChargeActive = { targetDate, published: true };
    return this.getFullChargeTargetStatus();
  }

  private async disableTargetFullCharge(): Promise<FullChargeTargetStatus> {
    if (!this.targetFullCharge && !this.fullChargeActive) {
      return this.getFullChargeTargetStatus();
    }

    const active = this.fullChargeActive;
    this.targetFullCharge = false;
    this.fullChargeActive = undefined;

    if (active) {
      const minute = floorToMinute(this.clock());
      this.startNormalEveningPending(active.targetDate, minute, true);
      await this.processPending(minute);
    }

    return this.getFullChargeTargetStatus();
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
      targetDate ?? appTime(now).toPlainDate().add({ days: 1 }),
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

  /** Called each UTC minute; all decisions are made using app civil time. */
  public async tick(): Promise<void> {
    const instant = this.clock();
    const minute = floorToMinute(instant);
    if (Temporal.Instant.compare(minute, this.lastMinute) <= 0) return;
    this.lastMinute = minute;
    const now = appTime(instant);
    if (
      this.pending &&
      Temporal.Instant.compare(minute, this.pending.retryUntil) > 0
    ) {
      this.pending = undefined;
    }
    if (now.hour === NIGHT_END.hour && now.minute === NIGHT_END.minute) {
      this.pending = undefined;
      this.fullChargeActive = undefined;
      await this.executeInMorning();
      return;
    }
    if (
      now.hour === EVENING_SOC_ADJUSTMENT_TIME.hour &&
      now.minute === EVENING_SOC_ADJUSTMENT_TIME.minute
    ) {
      const targetDate = now.toPlainDate().add({ days: 1 });
      if (this.targetFullCharge && !this.isAtFullSoc()) {
        this.pending = undefined;
        this.fullChargeActive = { targetDate, published: false };
      } else if (this.targetFullCharge) {
        this.releaseFullChargeToEvening(targetDate, minute);
      } else {
        this.startNormalEveningPending(targetDate, minute);
      }
    }
    if (this.fullChargeActive) {
      if (this.isAtFullSoc()) {
        this.releaseFullChargeToEvening(
          this.fullChargeActive.targetDate,
          minute,
          true,
        );
      } else if (!this.fullChargeActive.published) {
        await this.publishFullChargeLimit();
        this.fullChargeActive.published = true;
      }
    }
    await this.processPending(minute);
  }

  private releaseFullChargeToEvening(
    targetDate: Temporal.PlainDate,
    minute: Temporal.Instant,
    allowPostMidnightDrop = false,
  ): void {
    this.targetFullCharge = false;
    this.fullChargeActive = undefined;
    this.startNormalEveningPending(targetDate, minute, allowPostMidnightDrop);
  }

  private isAtFullSoc(): boolean {
    const rawSoc = this.readSoc();
    return finite(rawSoc) && rawSoc >= 100;
  }

  private publishFullChargeLimit(): Promise<void> {
    return this.mqttClient.publishJson(this.topic, { value: 100 });
  }

  private startNormalEveningPending(
    targetDate: Temporal.PlainDate,
    minute: Temporal.Instant,
    allowPostMidnightDrop = false,
  ): void {
    const normalRetryUntil = toTargetInstant(targetDate, NORMAL_RETRY_END);
    const usePostMidnightDrop =
      allowPostMidnightDrop &&
      Temporal.Instant.compare(minute, normalRetryUntil) > 0;
    const retryUntil = usePostMidnightDrop
      ? toTargetInstant(targetDate, POST_MIDNIGHT_RETRY_END)
      : normalRetryUntil;

    this.pending = {
      targetDate,
      retryUntil,
      retryAt: minute,
      fallbackPublished: false,
      stopAfterFallback: usePostMidnightDrop,
    };
  }

  private async processPending(minute: Temporal.Instant): Promise<void> {
    if (
      !this.pending ||
      Temporal.Instant.compare(minute, this.pending.retryAt) < 0
    ) {
      return;
    }

    const pending = this.pending;
    pending.retryAt = minute.add({ minutes: 5 });
    const shouldFallback = !pending.fallbackPublished;
    if (
      await this.executeInEvening(pending.targetDate, {
        fallback: shouldFallback,
      })
    ) {
      this.pending = undefined;
    } else if (shouldFallback) {
      pending.fallbackPublished = true;
      if (pending.stopAfterFallback) {
        this.pending = undefined;
      }
    }
  }
}
