import { WallboxChargeMode, type WallboxLocation } from "../globals.ts";
import type { VehicleSoc } from "../bmw-cardata/bmw-cardata.ts";
import { appTime, type Clock, timeUntilMorning } from "../app-time.ts";
import type { MqttClient } from "../mqtt-client.ts";
import { CommandBuilder, type SystemState } from "./command-builder.ts";
import {
  calculatePowerTargets,
  type InputState,
} from "./dynamic-power-calculator.ts";
import { runCommands } from "./power-controller.ts";
import { Temporal } from "../temporal.ts";

import { AssumedChargedTracker } from "./assumed-charged-tracker.ts";
import {
  BatterySupportController,
  type BatteryDischargeStatus,
} from "./battery-support-controller.ts";

const VEHICLE_SOC_MAX_AGE = Temporal.Duration.from({ minutes: 90 });

function freshVehicleSoc(
  reading: VehicleSoc | undefined,
  now: Temporal.Instant,
): number | undefined {
  if (!reading) return undefined;
  if (Temporal.Instant.compare(reading.observedAt, now) > 0) return undefined;
  if (
    Temporal.Instant.compare(reading.observedAt.add(VEHICLE_SOC_MAX_AGE), now) <
    0
  ) {
    return undefined;
  }
  return reading.percent;
}

type Readings = Omit<
  InputState & SystemState,
  | "preferredWallboxLocation"
  | "wallboxChargeMode"
  | "timeOfDay"
  | "remainingNight"
>;

interface Dependencies {
  telemetry: () => Readings;
  modes: () => Map<WallboxLocation, WallboxChargeMode>;
  preference: () => WallboxLocation;
  insideVehicleSoc?: () => VehicleSoc | undefined;
  clock: Clock;
  publisher: Pick<MqttClient, "publishJson">;
  enabled: boolean;
}

/** Owns one automatic charging cycle and its state across successive ticks. */
export class AutomaticChargingCycle {
  private readonly builder: CommandBuilder;
  private readonly support: BatterySupportController;
  private readonly assumedCharged: AssumedChargedTracker;
  private running = false;

  constructor(private readonly dependencies: Dependencies) {
    this.builder = new CommandBuilder(dependencies.clock);
    this.support = new BatterySupportController(dependencies.clock);
    this.assumedCharged = new AssumedChargedTracker(dependencies.clock);
  }

  getBatteryDischargeStatus(): BatteryDischargeStatus {
    return this.support.getDischargeStatus(
      this.dependencies.telemetry().telemetryValid !== false,
    );
  }

  /** Busy triggers are skipped, not queued. Publication failures reach the caller. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { telemetry, modes, insideVehicleSoc, clock, publisher, enabled } =
        this.dependencies;
      const now = clock();
      const insideVehicleSOC = freshVehicleSoc(insideVehicleSoc?.(), now);
      const state = {
        ...telemetry(),
        insideVehicleSOC,
        preferredWallboxLocation: this.dependencies.preference(),
        wallboxChargeMode: new Map(modes()),
        timeOfDay: appTime(now).toPlainTime(),
        remainingNight: timeUntilMorning(now),
      };
      this.assumedCharged.evaluate(state);
      const stateWithAssumedCharged = {
        ...state,
        assumedChargedLocations: this.assumedCharged.locations(),
      };
      const batterySupportWatts = this.support.allowanceFor(
        stateWithAssumedCharged,
        this.builder,
      );
      const targets = calculatePowerTargets({
        ...stateWithAssumedCharged,
        batterySupportWatts,
        batterySupportBlockedLocations: this.support.retryBlockedLocations(),
        batterySupportFailedLocations: this.support.failedLocations(),
      });

      // Preserve intent even if publication fails or is disabled. Capacity is
      // released by fresh device confirmation, not by transport success.
      const commands = this.builder.createCommandsFromPowerSettings(
        state,
        targets,
      );
      this.support.recordCommands(this.builder, targets);
      this.assumedCharged.recordCommands(state, targets, commands);
      await runCommands(commands, publisher, enabled, (location) => {
        const currentMode = modes().get(location);
        return currentMode === state.wallboxChargeMode.get(location)
          ? currentMode
          : WallboxChargeMode.Manual;
      });
    } finally {
      this.running = false;
    }
  }
}
