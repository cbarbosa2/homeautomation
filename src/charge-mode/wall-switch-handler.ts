import { POWER_CONTROL_ENABLED } from "../constants.ts";
import type { WallSwitchNotification } from "../device-telemetry.ts";
import { events, WallboxChargeMode, WallboxLocation } from "../globals.ts";
import type { MqttClient } from "../mqtt-client.ts";
import {
  CommandType,
  runCommands,
} from "../power-controller/power-controller.ts";
import type { PrometheusMetrics } from "../prometheus/prometheus.ts";
import { setChargeMode } from "./charge-mode-switcher.ts";

const mapIdAndPushesToChargeMode = new Map([
  ["0_1", WallboxChargeMode.Reserve],
  ["0_2", WallboxChargeMode.Sun],
  ["0_3", WallboxChargeMode.Manual],
  ["1_1", WallboxChargeMode.Battery],
  ["1_2", WallboxChargeMode.Night],
  ["1_3", WallboxChargeMode.Max],
  ["2_1", WallboxChargeMode.Battery],
  ["2_2", WallboxChargeMode.Night],
  ["2_3", WallboxChargeMode.Max],
  ["3_1", WallboxChargeMode.Reserve],
  ["3_2", WallboxChargeMode.Sun],
  ["3_3", WallboxChargeMode.Manual],
]);

const PUSH_COUNT_BY_EVENT = new Map<string, number>([
  ["single_push", 1],
  ["double_push", 2],
  ["triple_push", 3],
]);

const AMPS_FORCING_MANUAL_MODE = 6;

export function setupWallSwitchHandler(
  mqttClient: MqttClient,
  metrics: PrometheusMetrics,
  publicationEnabled = POWER_CONTROL_ENABLED,
): void {
  events.wallSwitchUpdated.subscribe((payload) => {
    return handleWallSwitch(metrics, payload);
  });

  const subscribeManualCurrent = (
    event: typeof events.wallboxCurrentInsideUpdated,
    location: WallboxLocation,
    commandType: CommandType,
  ): void => {
    event.subscribe(async (payload) => {
      if (payload !== AMPS_FORCING_MANUAL_MODE) return;

      const saved = setChargeMode(metrics, location, WallboxChargeMode.Manual);
      await Promise.all([
        saved,
        setWallboxOutOfManualCurrent(
          mqttClient,
          commandType,
          publicationEnabled,
        ),
      ]);
    });
  };

  subscribeManualCurrent(
    events.wallboxCurrentInsideUpdated,
    WallboxLocation.Inside,
    CommandType.InsideCurrent,
  );
  subscribeManualCurrent(
    events.wallboxCurrentOutsideUpdated,
    WallboxLocation.Outside,
    CommandType.OutsideCurrent,
  );
}

function setWallboxOutOfManualCurrent(
  mqttClient: MqttClient,
  commandType: CommandType,
  publicationEnabled: boolean,
): Promise<void> {
  return runCommands(
    [
      {
        type: commandType,
        value: AMPS_FORCING_MANUAL_MODE + 1,
      },
    ],
    mqttClient,
    publicationEnabled,
    // This explicit user gesture resets the setting after selecting Manual.
    () => undefined,
  );
}

async function handleWallSwitch(
  metrics: PrometheusMetrics,
  payload: WallSwitchNotification,
): Promise<void> {
  const firstEvent = payload.params.events[0];
  if (!firstEvent) return;
  const { id, event } = firstEvent;

  const pushes = PUSH_COUNT_BY_EVENT.get(event);
  if (pushes === undefined) return;

  const mode = mapIdAndPushesToChargeMode.get(`${id}_${pushes}`);
  if (mode == null) return;

  const location =
    id === 0 || id === 1 ? WallboxLocation.Inside : WallboxLocation.Outside;
  await setChargeMode(metrics, location, mode);
}
