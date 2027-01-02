import { globals, WallboxChargeMode, WallboxLocation } from "../globals.ts";
import { POWER_CONTROL_ENABLED, VICTRON_PORTAL_ID } from "../constants.ts";
import { CONTROL_PATHS, wallboxPath } from "../device-topics.ts";
import { logInfo } from "../logger.ts";
import type { MqttClient } from "../mqtt-client.ts";

export enum CommandType {
  InsideCurrent = "InsideCurrent",
  InsideStartStop = "InsideStartStop",
  OutsideCurrent = "OutsideCurrent",
  OutsideStartStop = "OutsideStartStop",
  BatteryMaxChargePower = "BatteryMaxChargePower",
}

export interface PowerCommand {
  type: CommandType;
  value: number;
}

/**
 * PowerController executes power control commands by publishing MQTT messages to Victron devices.
 *
 * This module translates PowerCommand objects into MQTT topics and messages that control:
 * - Wallbox charging current (amps) for inside and outside locations
 * - Wallbox start/stop commands to enable/disable charging
 * - Battery maximum charge power settings
 *
 * Commands can be simulated (logged without execution) when POWER_CONTROL_ENABLED is false,
 * useful for testing and development without affecting actual hardware.
 */
export async function runCommands(
  commands: PowerCommand[],
  mqttClient: Pick<MqttClient, "publishJson">,
  enabled = POWER_CONTROL_ENABLED,
  modeAt: (location: WallboxLocation) => WallboxChargeMode | undefined = (
    location,
  ) => globals.wallboxChargeMode.get(location),
): Promise<void> {
  for (const command of commands) {
    const location = commandLocation(command.type);
    if (location !== undefined && modeAt(location) === WallboxChargeMode.Manual)
      continue;
    const topic = getTopic(command);
    if (topic && enabled) {
      logInfo(`Running command: ${JSON.stringify(command)}`);
      await mqttClient.publishJson(topic, { value: command.value });
    } else {
      logInfo(`Simulating (disabled) command: ${JSON.stringify(command)}`);
    }
  }
}

function commandLocation(type: CommandType): WallboxLocation | undefined {
  switch (type) {
    case CommandType.InsideCurrent:
    case CommandType.InsideStartStop:
      return WallboxLocation.Inside;
    case CommandType.OutsideCurrent:
    case CommandType.OutsideStartStop:
      return WallboxLocation.Outside;
    default:
      return undefined;
  }
}

function getTopic(command: PowerCommand): string | undefined {
  const base = `W/${VICTRON_PORTAL_ID}/`;
  switch (command.type) {
    case CommandType.InsideCurrent:
      return `${base}${wallboxPath(WallboxLocation.Inside, "SetCurrent")}`;
    case CommandType.OutsideCurrent:
      return `${base}${wallboxPath(WallboxLocation.Outside, "SetCurrent")}`;
    case CommandType.InsideStartStop:
      return `${base}${wallboxPath(WallboxLocation.Inside, "StartStop")}`;
    case CommandType.OutsideStartStop:
      return `${base}${wallboxPath(WallboxLocation.Outside, "StartStop")}`;
    case CommandType.BatteryMaxChargePower:
      return `${base}${CONTROL_PATHS.batteryMaxChargePower}`;
    default:
      return undefined;
  }
}
