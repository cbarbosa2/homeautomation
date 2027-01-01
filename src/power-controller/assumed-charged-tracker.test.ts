import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import {
  WallboxChargeMode as Mode,
  WallboxLocation as L,
  WallboxStatus as S,
} from "../globals.ts";
import { Temporal } from "../temporal.ts";
import {
  AssumedChargedTracker,
  type AssumedChargedState,
} from "./assumed-charged-tracker.ts";
import type { CalculatedTargetResults } from "./dynamic-power-calculator.ts";
import { CommandType, type PowerCommand } from "./power-controller.ts";

function createClock(start = "2026-11-08T12:00:00Z") {
  let now = Temporal.Instant.from(start);
  return {
    clock: () => now,
    advance: (duration: Temporal.DurationLike) => {
      now = now.add(duration);
    },
  };
}

function makeState(
  overrides: Partial<{
    insidePower: number | undefined;
    outsidePower: number | undefined;
    insideStatus: S | undefined;
    outsideStatus: S | undefined;
    insideMode: Mode;
    outsideMode: Mode;
  }> = {},
): AssumedChargedState {
  const wallboxPower = new Map<L, number>();
  const insidePower = "insidePower" in overrides ? overrides.insidePower : 0;
  const outsidePower = "outsidePower" in overrides ? overrides.outsidePower : 0;
  if (insidePower !== undefined) wallboxPower.set(L.Inside, insidePower);
  if (outsidePower !== undefined) wallboxPower.set(L.Outside, outsidePower);

  const wallboxVictronStatus = new Map<L, S>();
  const insideStatus =
    "insideStatus" in overrides ? overrides.insideStatus : S.WaitingForStart;
  const outsideStatus =
    "outsideStatus" in overrides ? overrides.outsideStatus : S.WaitingForStart;
  if (insideStatus !== undefined)
    wallboxVictronStatus.set(L.Inside, insideStatus);
  if (outsideStatus !== undefined)
    wallboxVictronStatus.set(L.Outside, outsideStatus);

  return {
    wallboxPower,
    wallboxVictronStatus,
    wallboxChargeMode: new Map([
      [L.Inside, overrides.insideMode ?? Mode.Sun],
      [L.Outside, overrides.outsideMode ?? Mode.Manual],
    ]),
  };
}

const INSIDE_START_TARGETS: CalculatedTargetResults = {
  insideWallboxAmps: 10,
  outsideWallboxAmps: undefined,
  batteryChargePower: 0,
};

const INSIDE_START_COMMANDS: PowerCommand[] = [
  { type: CommandType.InsideCurrent, value: 10 },
  { type: CommandType.InsideStartStop, value: 1 },
];

test("flags wallbox as assumed charged after 30s at 0 W and not before", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState();

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  equal(tracker.locations().has(L.Inside), false);

  // Repeated StartStop: 1 commands during the 30s window must not reset the timer.
  for (let i = 0; i < 29; i++) {
    advance({ seconds: 1 });
    tracker.evaluate(state);
    equal(tracker.locations().has(L.Inside), false);
    tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  }

  advance({ seconds: 1 });
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));
  equal(tracker.locations().has(L.Outside), false);
});

test("clears pending timer if power rises above 0 W before 30s", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState();

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);

  advance({ seconds: 20 });
  state.wallboxPower.set(L.Inside, 1);
  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, []);

  // Even if power later drops back to 0 W while still charging (no new StartStop: 1),
  // the previous start attempt already succeeded.
  advance({ seconds: 15 });
  state.wallboxPower.set(L.Inside, 0);
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);
});

test("cancels pending timer when automation stops or switches to Manual before 30s", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState();

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);

  advance({ seconds: 20 });
  tracker.evaluate(state);
  tracker.recordCommands(
    state,
    {
      insideWallboxAmps: 0,
      outsideWallboxAmps: undefined,
      batteryChargePower: 0,
    },
    [{ type: CommandType.InsideStartStop, value: 0 }],
  );

  advance({ seconds: 15 });
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);

  // Start again, then switch to Manual before 30s.
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  advance({ seconds: 20 });
  state.wallboxChargeMode.set(L.Inside, Mode.Manual);
  tracker.evaluate(state);
  advance({ seconds: 15 });
  state.wallboxChargeMode.set(L.Inside, Mode.Sun);
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);
});

test("does not trigger flag when wallbox power telemetry is missing", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState();

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);

  advance({ seconds: 30 });
  state.wallboxPower.delete(L.Inside);
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);
});

test("resets flag immediately on wallbox status change and after 1 hour", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState({ insideStatus: S.WaitingForStart });

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  advance({ seconds: 30 });
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  // Stale status telemetry and mode changes must preserve the flag.
  advance({ minutes: 10 });
  state.wallboxVictronStatus.delete(L.Inside);
  state.wallboxChargeMode.set(L.Inside, Mode.Max);
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  // Returning with the same status keeps the flag active.
  state.wallboxVictronStatus.set(L.Inside, S.WaitingForStart);
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  // Changing status resets the flag immediately.
  state.wallboxVictronStatus.set(L.Inside, S.Disconnected);
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);

  // Trigger again and verify 1-hour expiry resets it even without status change.
  state.wallboxVictronStatus.set(L.Inside, S.WaitingForStart);
  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  advance({ seconds: 30 });
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  advance({ minutes: 59, seconds: 59 });
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  advance({ seconds: 1 });
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);
});

test("handles self-induced StartCharging -> StopCharging -> WaitingForStart settling without clearing flag", () => {
  const { clock, advance } = createClock();
  const tracker = new AssumedChargedTracker(clock);
  const state = makeState({ insideStatus: S.StartCharging });

  tracker.evaluate(state);
  tracker.recordCommands(state, INSIDE_START_TARGETS, INSIDE_START_COMMANDS);
  advance({ seconds: 30 });
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  // After StartStop: 0, EVCS transitions StartCharging -> StopCharging -> WaitingForStart.
  advance({ seconds: 1 });
  state.wallboxVictronStatus.set(L.Inside, S.StopCharging);
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  advance({ seconds: 1 });
  state.wallboxVictronStatus.set(L.Inside, S.WaitingForStart);
  tracker.evaluate(state);
  ok(tracker.locations().has(L.Inside));

  // Once settled at WaitingForStart, any subsequent status change clears the flag.
  advance({ seconds: 1 });
  state.wallboxVictronStatus.set(L.Inside, S.Connected);
  tracker.evaluate(state);
  equal(tracker.locations().has(L.Inside), false);
});
