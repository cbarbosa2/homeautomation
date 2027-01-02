import {
  WallboxChargeMode as Mode,
  WallboxLocation as L,
  WallboxStatus as Status,
} from "../globals.ts";
import type { Clock } from "../app-time.ts";
import { logInfo } from "../logger.ts";
import { Temporal } from "../temporal.ts";
import { finite } from "../utils/index.ts";
import {
  type CalculatedTargetResults,
  LOCATIONS,
} from "./dynamic-power-calculator.ts";
import { CommandType, type PowerCommand } from "./power-controller.ts";
import { canCharge } from "./wallbox-policy.ts";

export const NO_POWER_START_TIMEOUT = Temporal.Duration.from({ seconds: 30 });
export const ASSUMED_CHARGED_DURATION = Temporal.Duration.from({ hours: 1 });

const TRANSITIONAL_STATUSES = new Set<Status>([
  Status.StartCharging,
  Status.StopCharging,
]);

const IDLE_SETTLE_STATUSES = new Set<Status>([
  Status.Connected,
  Status.WaitingForSun,
  Status.WaitingForStart,
  Status.LowSOC,
]);

export interface AssumedChargedState {
  wallboxPower: Map<L, number>;
  wallboxVictronStatus: Map<L, Status>;
  wallboxChargeMode: Map<L, Mode>;
}

interface AssumedChargedEntry {
  status: Status;
  expiresAt: Temporal.Instant;
  settling: boolean;
}

function locationName(location: L): string {
  return location === L.Inside ? "inside" : "outside";
}

/**
 * Flags a wallbox as assumed charged if an automatic start attempt draws 0 W
 * for 30 seconds, resetting when the wallbox status changes or after 1 hour.
 */
export class AssumedChargedTracker {
  private pendingStarts = new Map<L, Temporal.Instant>();
  private assumedCharged = new Map<L, AssumedChargedEntry>();

  constructor(private readonly clock: Clock) {}

  locations(): ReadonlySet<L> {
    return new Set(this.assumedCharged.keys());
  }

  evaluate(state: AssumedChargedState): void {
    const now = this.clock();
    for (const l of LOCATIONS) {
      const status = state.wallboxVictronStatus.get(l);
      const power = state.wallboxPower.get(l);
      const mode = state.wallboxChargeMode.get(l);

      const entry = this.assumedCharged.get(l);
      if (entry) {
        this.updateAssumedChargedEntry(l, entry, status, now);
        this.pendingStarts.delete(l);
        continue;
      }

      const startedAt = this.pendingStarts.get(l);
      if (!startedAt) continue;

      if (
        mode === Mode.Manual ||
        status === undefined ||
        !canCharge(status) ||
        !finite(power) ||
        power > 0
      ) {
        this.pendingStarts.delete(l);
        continue;
      }

      if (
        Temporal.Instant.compare(now, startedAt.add(NO_POWER_START_TIMEOUT)) >=
        0
      ) {
        this.pendingStarts.delete(l);
        const expiresAt = now.add(ASSUMED_CHARGED_DURATION);
        this.assumedCharged.set(l, {
          status,
          expiresAt,
          settling: TRANSITIONAL_STATUSES.has(status),
        });
        logInfo(
          `Flagged ${locationName(l)} wallbox as assumed charged (0 W for 30s, status=${status}, expires=${expiresAt.toString()})`,
        );
      }
    }
  }

  private updateAssumedChargedEntry(
    location: L,
    entry: AssumedChargedEntry,
    status: Status | undefined,
    now: Temporal.Instant,
  ): void {
    if (Temporal.Instant.compare(now, entry.expiresAt) >= 0) {
      this.assumedCharged.delete(location);
      logInfo(
        `Cleared assumed-charged flag for ${locationName(location)} wallbox (1h elapsed)`,
      );
      return;
    }

    if (status === undefined) return;

    if (entry.settling) {
      // Wait for self-induced StartCharging/StopCharging to settle.
      if (TRANSITIONAL_STATUSES.has(status)) return;

      if (IDLE_SETTLE_STATUSES.has(status)) {
        entry.status = status;
        entry.settling = false;
        return;
      }

      this.assumedCharged.delete(location);
      logInfo(
        `Cleared assumed-charged flag for ${locationName(location)} wallbox (status changed to ${status})`,
      );
      return;
    }

    if (status !== entry.status) {
      this.assumedCharged.delete(location);
      logInfo(
        `Cleared assumed-charged flag for ${locationName(location)} wallbox (status changed from ${entry.status} to ${status})`,
      );
    }
  }

  recordCommands(
    state: AssumedChargedState,
    targets: CalculatedTargetResults,
    commands: readonly PowerCommand[],
  ): void {
    const now = this.clock();
    for (const l of LOCATIONS) {
      if (this.assumedCharged.has(l)) {
        this.pendingStarts.delete(l);
        continue;
      }

      const status = state.wallboxVictronStatus.get(l);
      const power = state.wallboxPower.get(l);
      const mode = state.wallboxChargeMode.get(l);
      const target =
        l === L.Inside ? targets.insideWallboxAmps : targets.outsideWallboxAmps;
      const switchType =
        l === L.Inside
          ? CommandType.InsideStartStop
          : CommandType.OutsideStartStop;
      const startIssued = commands.some(
        (command) => command.type === switchType && command.value === 1,
      );
      const stopIssued = commands.some(
        (command) => command.type === switchType && command.value === 0,
      );

      if (
        stopIssued ||
        mode === Mode.Manual ||
        !canCharge(status) ||
        target === undefined ||
        target <= 0 ||
        (finite(power) && power > 0)
      ) {
        this.pendingStarts.delete(l);
        continue;
      }

      if (
        startIssued &&
        finite(power) &&
        power <= 0 &&
        !this.pendingStarts.has(l)
      ) {
        this.pendingStarts.set(l, now);
      }
    }
  }
}
