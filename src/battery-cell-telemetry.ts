import { BATTERY_CELL_PATHS } from "./device-topics.ts";
import { type Clock, systemClock } from "./app-time.ts";
import { isFreshReading } from "./control-telemetry.ts";
import { Temporal } from "./temporal.ts";
import { finite } from "./utils/index.ts";

const BATTERY_CELL_PATH_SET = new Set(Object.values(BATTERY_CELL_PATHS));

type VoltageSample = {
  voltage: number;
  packName: string | null;
  at: Temporal.Instant;
};

export class BatteryCellTelemetry {
  private packs = new Map<string, { value: string; at: Temporal.Instant }>();
  private minimums: VoltageSample[] = [];
  private maximums: VoltageSample[] = [];

  constructor(private now: Clock = systemClock) {}

  record(path: string, value: unknown): void {
    if (!BATTERY_CELL_PATH_SET.has(path)) return;
    const now = this.now();
    this.prune(now);
    if (path.endsWith("CellId")) {
      if (typeof value === "string" && value.trim().length > 0) {
        this.packs.set(path, { value, at: now });
      } else {
        this.packs.delete(path);
      }
      return;
    }

    if (!finite(value) || value < 0) return;

    const isMinimum = path === BATTERY_CELL_PATHS.minCellVoltage;
    const pack = this.packs.get(
      isMinimum
        ? BATTERY_CELL_PATHS.minVoltagePackName
        : BATTERY_CELL_PATHS.maxVoltagePackName,
    );
    const packName = pack && isFreshReading(pack.at, now) ? pack.value : null;
    const samples = isMinimum ? this.minimums : this.maximums;
    samples.push({ voltage: value, packName, at: now });
  }

  invalidate(): void {
    // Historical observations remain valid through a broker disconnect.
    this.packs.clear();
  }

  private prune(now: Temporal.Instant): void {
    const cutoff = now.subtract({ hours: 12 });
    this.minimums = this.minimums.filter(
      (sample) => Temporal.Instant.compare(sample.at, cutoff) >= 0,
    );
    this.maximums = this.maximums.filter(
      (sample) => Temporal.Instant.compare(sample.at, cutoff) >= 0,
    );
  }

  private extreme(
    samples: VoltageSample[],
    minimum: boolean,
    now: Temporal.Instant,
  ): VoltageSample | null {
    let result: VoltageSample | null = null;
    for (const sample of samples) {
      if (Temporal.Instant.compare(sample.at, now) > 0) continue;
      if (result === null) {
        result = sample;
        continue;
      }

      const isMoreExtreme = minimum
        ? sample.voltage < result.voltage
        : sample.voltage > result.voltage;
      const isNewerTie =
        sample.voltage === result.voltage &&
        Temporal.Instant.compare(sample.at, result.at) >= 0;
      if (isMoreExtreme || isNewerTie) {
        result = sample;
      }
    }
    return result;
  }

  snapshot() {
    const now = this.now();
    this.prune(now);
    const minimum = this.extreme(this.minimums, true, now);
    const maximum = this.extreme(this.maximums, false, now);

    return {
      minCellVoltage: minimum?.voltage ?? null,
      maxCellVoltage: maximum?.voltage ?? null,
      minVoltagePackName: minimum?.packName ?? null,
      maxVoltagePackName: maximum?.packName ?? null,
      minCellVoltageAt: minimum?.at.toString() ?? null,
      maxCellVoltageAt: maximum?.at.toString() ?? null,
    };
  }
}
