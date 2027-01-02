export function powerToAmps(power: number): number {
  return Math.round(power / SYSTEM_VOLTAGE);
}

export function ampsToPower(amps: number): number {
  return Math.round(amps * SYSTEM_VOLTAGE);
}

export const SYSTEM_VOLTAGE = 240;

export const BATTERY_CAPACITY_KWH = 40;

export function kwhToSoc(kwh: number): number {
  return (100 * kwh) / BATTERY_CAPACITY_KWH;
}

export function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
