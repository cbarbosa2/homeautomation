import { type Clock, systemClock } from "./app-time.ts";
import { Temporal } from "./temporal.ts";
import { WallboxLocation as L, type WallboxStatus } from "./globals.ts";
import {
  CONTROL_PATHS,
  CONTROL_TOPICS,
  wallboxPath,
  validControlValue,
} from "./device-topics.ts";

const READING_FRESHNESS_WINDOW = Temporal.Duration.from({ seconds: 60 });
const CONTROL_TOPIC_BY_PATH = new Map(
  CONTROL_TOPICS.map((topic) => [topic.path, topic]),
);

export function isFreshReading(
  recordedAt: Temporal.Instant,
  now: Temporal.Instant,
): boolean {
  return (
    Temporal.Instant.compare(now, recordedAt) >= 0 &&
    Temporal.Instant.compare(now, recordedAt.add(READING_FRESHNESS_WINDOW)) <= 0
  );
}

export interface ControlSnapshot {
  gridPower: number | undefined;
  batterySOC: number | undefined;
  batteryPower: number | undefined;
  batteryMinSOC: number | undefined;
  batteryMaxChargePower: number | undefined;
  pvInverterPower: number;
  pvChargerPower: number | undefined;
  wallboxPower: Map<L, number>;
  wallboxVictronStatus: Map<L, WallboxStatus>;
  wallboxSetCurrent: Map<L, number>;
  wallboxStartStop: Map<L, number>;
  telemetryValid: boolean;
  observedAt: Map<string, Temporal.Instant>;
}

/** Validity belongs to each reading; a keepalive is not a measurement. */
export class ControlTelemetry {
  private readings = new Map<string, { value: number; at: Temporal.Instant }>();

  constructor(private now: Clock = systemClock) {}

  record(path: string, value: unknown): void {
    const topic = CONTROL_TOPIC_BY_PATH.get(path);
    if (!topic?.control) return;

    if (!validControlValue(topic.control, value)) {
      this.readings.delete(path);
      return;
    }

    this.readings.set(path, { value, at: this.now() });
  }

  invalidate(): void {
    this.readings.clear();
  }

  value(path: string): number | undefined {
    return this.valueAt(path, this.now());
  }

  private valueAt(path: string, now: Temporal.Instant): number | undefined {
    const reading = this.readings.get(path);
    if (!reading) return undefined;
    return isFreshReading(reading.at, now) ? reading.value : undefined;
  }

  snapshot(): ControlSnapshot {
    const now = this.now();
    const pvInverterPower = this.valueAt(CONTROL_PATHS.pvInverterPower, now);
    const map = (field: string) =>
      new Map(
        [L.Inside, L.Outside].flatMap((l) => {
          const value = this.valueAt(wallboxPath(l, field), now);
          return value === undefined ? [] : [[l, value] as const];
        }),
      );

    return {
      telemetryValid: CONTROL_TOPICS.every(
        (topic) =>
          topic.optional || this.valueAt(topic.path, now) !== undefined,
      ),
      gridPower: this.valueAt(CONTROL_PATHS.gridPower, now),
      batterySOC: this.valueAt(CONTROL_PATHS.batterySOC, now),
      batteryPower: this.valueAt(CONTROL_PATHS.batteryPower, now),
      batteryMinSOC: this.valueAt(CONTROL_PATHS.batteryMinSOC, now),
      batteryMaxChargePower: this.valueAt(
        CONTROL_PATHS.batteryMaxChargePower,
        now,
      ),
      pvInverterPower: pvInverterPower ?? 0,
      pvChargerPower: this.valueAt(CONTROL_PATHS.pvChargerPower, now),
      wallboxPower: map("Ac/Power"),
      wallboxVictronStatus: map("Status"),
      wallboxSetCurrent: map("SetCurrent"),
      wallboxStartStop: map("StartStop"),
      observedAt: new Map(
        [...this.readings]
          .filter(([, reading]) => isFreshReading(reading.at, now))
          .map(([path, reading]) => [path, reading.at]),
      ),
    };
  }
}
