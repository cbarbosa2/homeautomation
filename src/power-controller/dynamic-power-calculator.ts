import type { Temporal } from "../temporal.ts";
import { wallboxAmps } from "./wallbox-policy.ts";
import {
  WallboxChargeMode as Mode,
  WallboxLocation as Location,
  type WallboxStatus as Status,
} from "../globals.ts";
import { SYSTEM_VOLTAGE } from "../utils/index.ts";
import { MAX_BATTERY_CHARGE_POWER, MAX_GRID_AMPS } from "./power-constants.ts";

import {
  chargeModePolicy,
  validTelemetry,
  type ModePolicy,
  type Supply,
} from "./charge-mode-policy.ts";

export interface PowerResources {
  valid: boolean;
  automatic: Location[];
  measured: number;
  installation: number;
  solar: number;
}

export const LOCATIONS = [Location.Inside, Location.Outside];

export interface SupplyConstraint {
  locations: Location[];
  watts: number;
}

export interface CalculatedTargetResults {
  insideWallboxAmps: number | undefined;
  outsideWallboxAmps: number | undefined;
  batteryChargePower: number | undefined;
  sharedBudgetWatts?: number;
  supplyConstraints?: SupplyConstraint[];
  unrestrictedLocations?: Location[];
}

export function targetAmpsFor(
  targets: CalculatedTargetResults,
  location: Location,
): number | undefined {
  return location === Location.Inside
    ? targets.insideWallboxAmps
    : targets.outsideWallboxAmps;
}

export interface InputState {
  telemetryValid?: boolean;
  batterySupportWatts?: number;
  batterySupportBlockedLocations?: ReadonlySet<Location>;
  batterySupportFailedLocations?: ReadonlySet<Location>;
  assumedChargedLocations?: ReadonlySet<Location>;
  insideVehicleSOC?: number | undefined;
  preferredWallboxLocation: Location;
  gridPower: number | undefined;
  batteryMinSOC: number | undefined;
  batterySOC: number | undefined;
  batteryPower: number | undefined;
  pvInverterPower: number | undefined;
  pvChargerPower?: number | undefined;
  wallboxPower: Map<Location, number>;
  wallboxVictronStatus: Map<Location, Status>;
  wallboxChargeMode: Map<Location, Mode>;
  timeOfDay: Temporal.PlainTime;
  remainingNight?: Temporal.Duration;
}

/** Energy balance counts Manual consumption as household load. */
export function powerResources(state: InputState): PowerResources {
  const automatic = LOCATIONS.filter(
    (l) => state.wallboxChargeMode.get(l) !== Mode.Manual,
  );
  const measured = automatic.reduce(
    (sum, l) => sum + Math.max(0, state.wallboxPower.get(l) ?? 0),
    0,
  );
  const valid = validTelemetry(state);
  if (!valid) {
    return {
      valid,
      automatic,
      measured,
      installation: 12 * SYSTEM_VOLTAGE,
      solar: 0,
    };
  }

  const gridPower = state.gridPower as number;
  const batteryPower = state.batteryPower as number;
  const pvInverterPower = state.pvInverterPower as number;
  const pvChargerPower = state.pvChargerPower as number;

  return {
    valid,
    automatic,
    measured,
    installation: Math.max(
      0,
      MAX_GRID_AMPS * SYSTEM_VOLTAGE -
        gridPower +
        measured +
        Math.max(0, batteryPower),
    ),
    solar: Math.max(
      0,
      Math.min(
        pvInverterPower + pvChargerPower,
        measured + batteryPower - gridPower,
      ),
    ),
  };
}

export function priorityOrder(state: InputState): Location[] {
  return state.preferredWallboxLocation === Location.Outside
    ? [Location.Outside, Location.Inside]
    : LOCATIONS;
}

/** Assess unrestricted intent before limited requests, independent of preference. */
export function effectivePolicies(
  state: InputState,
): Map<Location, ModePolicy> {
  const policies = new Map(
    LOCATIONS.map((l) => [l, chargeModePolicy(state, l)]),
  );
  // A retry delay restricts battery support, but genuine solar remains usable.
  for (const [l, policy] of policies) {
    if (policy.supply !== "battery") continue;
    if (state.batterySupportFailedLocations?.has(l)) {
      policies.set(l, { supply: "stopped", reason: "no-discharge" });
    } else if (state.batterySupportBlockedLocations?.has(l)) {
      policies.set(l, { supply: "solar", reason: "battery-retry" });
    }
  }
  const resources = powerResources(state);
  let remaining = resources.installation;
  let unrestricted = 0;
  for (const l of priorityOrder(state)) {
    if (policies.get(l)?.supply !== "unrestricted") continue;
    const watts =
      wallboxAmps(l, state.wallboxVictronStatus.get(l), remaining) *
      SYSTEM_VOLTAGE;
    unrestricted += watts;
    remaining -= watts;
  }
  if (unrestricted === 0) return policies;

  const projectedImport =
    (state.gridPower ?? Infinity) -
    resources.measured +
    unrestricted +
    Math.max(0, state.batteryPower ?? 0);
  for (const [l, policy] of policies) {
    const isSolar = policy.supply === "solar";
    const isSpilloverBattery =
      policy.supply === "battery" &&
      state.wallboxChargeMode.get(l) !== Mode.Battery &&
      state.wallboxChargeMode.get(l) !== Mode.Reserve;
    if (!isSolar && !isSpilloverBattery) continue;

    const maxImport = isSolar ? 0 : 99;
    if (projectedImport > maxImport) {
      policies.set(l, { supply: "stopped", reason: "unrestricted-import" });
    }
  }
  return policies;
}

function availableWattsForSupply(
  supply: Supply | undefined,
  remaining: number,
  remainingSolar: number,
  remainingSupport: number,
): number {
  switch (supply) {
    case "unrestricted":
      return remaining;
    case "solar":
      return Math.min(remaining, remainingSolar, remainingSupport);
    case "battery":
      return Math.min(remaining, remainingSupport);
    default:
      return 0;
  }
}

/** Allocate each watt once, keeping installation and source constraints distinct. */
export function calculatePowerTargets(
  state: InputState,
): CalculatedTargetResults {
  const resources = powerResources(state);
  const policies = effectivePolicies(state);
  const solarLocations = LOCATIONS.filter(
    (l) => policies.get(l)?.supply === "solar",
  );
  const batteryActive = LOCATIONS.some(
    (l) => policies.get(l)?.supply === "battery",
  );
  const support = batteryActive
    ? Math.max(resources.solar, state.batterySupportWatts ?? 0)
    : resources.solar;
  let remaining = resources.installation;
  let remainingSolar = resources.solar;
  let remainingSupport = support;
  const targets = new Map<Location, number | undefined>();
  for (const l of priorityOrder(state)) {
    const supply = policies.get(l)?.supply;
    if (supply === "manual") {
      targets.set(l, undefined);
      continue;
    }
    const available = availableWattsForSupply(
      supply,
      remaining,
      remainingSolar,
      remainingSupport,
    );
    const amps = wallboxAmps(l, state.wallboxVictronStatus.get(l), available);
    const watts = amps * SYSTEM_VOLTAGE;
    targets.set(l, amps);
    remaining -= watts;
    remainingSolar = Math.max(0, remainingSolar - watts);
    remainingSupport = Math.max(0, remainingSupport - watts);
  }
  const constraints: SupplyConstraint[] = [];
  if (solarLocations.length)
    constraints.push({ locations: solarLocations, watts: resources.solar });
  if (batteryActive) {
    constraints.push({ locations: resources.automatic, watts: support });
  } else if (solarLocations.length) {
    // Include outstanding consumption of other sources when reserving limited supply.
    constraints.push({
      locations: resources.automatic,
      watts: resources.solar,
    });
  }
  const batteryAvailable = resources.valid
    ? Math.max(
        0,
        MAX_GRID_AMPS * SYSTEM_VOLTAGE -
          (state.gridPower as number) +
          Math.max(0, state.batteryPower as number),
      )
    : remaining;
  return {
    insideWallboxAmps: targets.get(Location.Inside),
    outsideWallboxAmps: targets.get(Location.Outside),
    batteryChargePower:
      batteryActive && (state.batterySupportWatts ?? 0) > 0
        ? 0
        : Math.floor(Math.min(MAX_BATTERY_CHARGE_POWER, batteryAvailable)),
    sharedBudgetWatts: resources.installation,
    supplyConstraints: constraints,
    unrestrictedLocations: LOCATIONS.filter(
      (l) => policies.get(l)?.supply === "unrestricted",
    ),
  };
}
