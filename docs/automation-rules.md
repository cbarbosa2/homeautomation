# Automation rules

Manage overnight battery charging when daytime solar energy is insufficient, and control the inside and outside wallboxes. These rules describe the intended behavior.

## Charging modes

SOC means the home battery's state of charge. SOC margins are percentage points. All times use **Europe/Lisbon**, including daylight-saving changes. Night runs from 22:00 inclusive to 08:00 exclusive; remaining hours until 08:00 are rounded up to whole hours.

Remaining hours use actual elapsed time until the next Lisbon 08:00, including any daylight-saving clock change.

“Solar surplus” is excess solar power available after household consumption, diverted to a wallbox instead of battery charging. “Maximum possible” means the highest power allowed by charger limits, grid capacity, and wallbox priority.

| ID | Mode | Behavior |
| --- | --- | --- |
| 1 | Manual | Send no automatic wallbox current or start/stop commands, including grid protection. The user is responsible for its current and grid impact. |
| 2 | Sun | Use solar surplus while battery SOC is above minimum SOC + 1 percentage point; target zero whole-house grid import. |
| 3 | Reserve | Sun by day. At night, use battery support while SOC is above minimum SOC + 2 percentage points per rounded-up remaining hour until 08:00; otherwise use Sun. Battery support also requires SOC strictly above minimum SOC + 4 percentage points. |
| 4 | Battery | Use battery support strictly above minimum SOC + 4 percentage points. At or below that threshold, genuine solar surplus remains usable without Sun's minimum-SOC eligibility guard. |
| 5 | Night | Maximum possible charging at night; Sun by day. |
| 6 | Max | Maximum possible charging at any time using grid, battery and solar. |

Battery and battery-supported Reserve increase EV demand toward **6000 W of
measured battery discharge**, reducing it above that ceiling. They have no
100 W grid-import target; installation grid protection still applies. The
above-95% battery-support exception in Sun and daytime Night retains its
whole-house grid-import target below **100 W**. Solar operation targets zero import. Battery and nighttime Reserve pause while the battery is
charging below minimum SOC; grid-funded battery charging is not EV headroom.

Strictly **above 95% SOC**, Sun, Reserve and daytime Night use battery-supported
operation, overriding Reserve's overnight reserve margin. At exactly 95% or below,
the ordinary rules apply. This exception still requires fresh telemetry and
SOC strictly above minimum SOC + 4 percentage points. Reserve uses its 6000 W
discharge target; Sun and daytime Night retain their below-100 W grid target.

The inside wallbox charges the BMW i3. In Sun, Reserve, Battery and Night, a BMW
SOC reading of at least 90% and no more than 90 minutes old stops it, including
during the above-95% exception. Missing or older BMW readings do not interrupt
charging. Max and Manual are exempt. BMW telemetry may lag, so 90% is approximate.

When the automation tries to start charging a wallbox and measured wallbox power
does not rise above **0 W** during the first **30 seconds**, an internal
per-wallbox assumed-charged flag stops automatic charging on that wallbox (in
all automatic modes; Manual remains exempt) and frees power for the other
wallbox without creating a battery-support retry delay. Missing or stale power
readings cannot trigger this flag. The flag resets when the wallbox's Victron
status changes (after any self-induced `StartCharging` / `StopCharging`
transition settles back to an idle status) or after **1 hour**, whichever comes
first. The flag is held in memory, survives stale status telemetry and mode
changes, and is discarded on service restart.

For example, at 23:00 Reserve's ordinary battery-support condition requires SOC
above minimum SOC + 18 percentage points.

### Battery support regulation

Assume discharge is available strictly when SOC is above minimum SOC + **4
percentage points**. This applies to Battery, nighttime Reserve and the
above-95% exception. Reserve also retains its remaining-night margin. Exactly
minimum SOC + 4 does not permit battery support. There is no extra hysteresis.

One eligible wallbox at a time starts at **10 A**, in priority order, subject to
installation headroom and outstanding device commands. Continuing loads increase
in whole-amp steps only after fresh settings and measured power confirm the
preceding command, retaining increase smoothing. Battery and Reserve use fresh
signed battery power to add remaining discharge headroom to reserved automatic
EV current, up to the shared 6000 W discharge ceiling. This includes household
and Manual consumption without mistaking lower measured voltage or vehicle
ramp-up for a need to reduce the current setting. No observed discharge is required to start.

Startup and increases allow a bounded 30-second inverter response window,
starting when command building first produces the nonzero allocation rather
than while smoothing or reservations delay it. Repeated commands do not extend
that window. Startup retains the full 30 seconds even if the car initially draws
little power and grid import is already below target, allowing the car and
inverter to ramp together. Battery and Reserve reduce demand when fresh battery
power exceeds 6000 W of discharge; small grid-import excursions do not reduce
these modes. Sun and daytime Night's battery-support exception still regulate
against their grid target. Charging stops below the 7 A continuation threshold.
Sun retains its zero-import target when sharing power with a battery-supported
EV; a shared grid-constrained request can therefore limit combined allocation.

For Battery and battery-supported Reserve, fresh grid import above **1000 W**
with no measured battery discharge starts a per-wallbox **30-second** watchdog.
A later drop to 1000 W or below does **not** reset that timer. Any measured
negative battery power resets it, even a small discharge. Once more than
30 seconds have elapsed without discharge, stop the affected wallbox when fresh
grid import is above 1000 W, then apply its 15-minute retry delay. Missing or
unchanged observations cannot themselves establish a failure. An ended charging
attempt or selected mode change discards its watchdog; every retry gets a new
attempt. Real discharge permits continued charging even with import above 1000 W,
subject to the discharge ceiling and installation protection.

After power regulation or insufficient available power stops an active or pending
battery-supported allocation, that wallbox waits **15 minutes** before another
battery-supported start. The delay starts with the first zero allocation built
for that stop; repeated stop commands do not extend it. Temporary command-builder
waits for smoothing or outstanding reservations do not create a delay when the
power allocator still requests charging. Each failed retry starts
a new delay. The other wallbox may still charge according to priority. Genuine
solar surplus remains usable during the delay.

This applies to Battery, nighttime Reserve and the above-95% exception. SOC
ineligibility, vehicle cutoff, disconnection and stale telemetry do not create a
retry delay. Existing delays survive telemetry interruptions and priority changes,
but a selected mode change clears that wallbox's delay. Delays are held in memory
and discarded on service restart. At expiry, normal eligibility, fresh telemetry,
command confirmation and smoothing still apply. There are no discharge probes,
learned ceilings or failure baselines.

Household and Manual loads remain outside automatic intervention. If these loads
or an unrestricted EV require import above a constrained EV's whole-house target,
pause that constrained EV even when it has priority. Include pending unrestricted
starts when assessing this conflict, so changing measured import cannot alternate
priority between infeasible modes.

## Wallbox priority

Both wallboxes may charge simultaneously. The charger whose mode was most recently set gets priority for available power; the other uses the remainder, subject to its mode. Reapplying the same mode also claims priority. Dashboard Set buttons, physical switches, and API mode commands all follow this rule, including Manual selections.

The preference is retained when that vehicle is fully charged, disconnected, encounters an error preventing charging, switches to Manual, or its mode conditions do not permit charging. The other charger may use available power meanwhile. The preferred charger regains priority automatically when eligible again. A pause caused by insufficient available power also retains preference.

Persist the preference together with both modes and restore it on restart. Loading modes at startup does not count as setting them. Inside is preferred when no valid saved preference exists. Charging-start order does not affect priority.

Eligible automatic wallboxes receive power in priority order. With fresh telemetry, battery charging disregards allocated automatic wallbox power and wallbox reservations, taking remaining installation headroom from measured grid and battery power up to its **28 A** maximum (while still dropping to **0 W** during active battery-supported EV operation); 1-second re-evaluation throttles battery charging once a vehicle actually draws power. Within the conservative 12 A shared budget, eligible automatic wallboxes still claim power first and battery charging receives the remainder.

## Overnight battery target

At **22:01**, set the battery's minimum SOC using tomorrow's solar forecast (preferring Forecast.Solar, falling back to Victron) and current SOC (falling back to **10%** if current SOC is unavailable or invalid). At **08:00**, reset minimum SOC to **5%**.

Use a forecast for the required Lisbon calendar date fetched no more than **six hours** ago (Forecast.Solar first, then Victron if Forecast.Solar is unavailable, stale, or missing that date). A forecast of zero is valid; a missing or invalid forecast is not.

If neither provider has a fresh valid forecast at the evening adjustment, publish the seasonal floor (**30%** from October 15 through February, otherwise **10%**) as a fallback on the first failure and retry **every five minutes until 00:01** (inclusive, allowing a final retry after the 00:00 forecast refresh), stopping once a full target calculation succeeds (using Forecast.Solar or Victron). Subsequent failed retries do not republish the seasonal floor once it has been published. Keep forecast fetching hourly. Retries retain the original forecast target date and use current SOC (or 10% if unavailable) and remaining hours at the time of the successful retry. If none succeeds, the seasonal floor remains in effect until the normal morning reset.

Do not catch up scheduled SOC adjustments missed while the service was stopped. Pending retries are held in memory and discarded on restart.

The evening calculation uses a **40 kWh** battery, **95%** charging efficiency, and **2–20 kWh** expected daytime consumption. The seasonal floor is **30% from October 15 through February**, otherwise **10%**; the ceiling is **90%**.

With `E` = tomorrow's forecast in kWh × 0.95, `F` = seasonal floor, `S` = current SOC, and `H` = rounded-up hours until 08:00:

```text
lower = F − 100 × (E − 20) / 40
upper = 90 − 100 × (E − 2) / 40
target = max(F, min(max(S − 2 × H, lower), upper, 90))
```

This reserves energy for the next day while allowing overnight consumption and leaving room for solar charging. See [the target calculation](../src/tasks/set-soc-limit-task.ts).

An optional **evening 100% SOC target** can be armed from the dashboard (held in memory; discarded on service restart). When armed, the service publishes a **100%** minimum SOC at 22:01—or immediately if armed during the overnight window (22:01 inclusive to 08:00 exclusive) while battery SOC is below 100%. Once fresh battery SOC reaches **100%** (checked each minute, or immediately if already at 100% when armed overnight or at 22:01), the flag resets and minimum SOC drops to the normal calculated target for that evening's forecast date (using the normal seasonal-floor fallback and retry behavior). Cancelling the flag while active overnight also drops minimum SOC immediately to that evening's normal target. If 100% SOC is not reached before the 08:00 morning reset to 5%, the flag stays armed and tries again the following evening.

## Current limits

- Start charging only with at least **10 A** available.
- Once charging, continue at **7 A** or above; stop below that threshold.
- Maximum current: **20 A inside**, **32 A outside**, **28 A battery charging**.

## Grid protection

Keep grid current below **28 A**, leaving a **2 A margin** beneath the installation's 30 A limit. Continuously monitor grid power and adjust automatic wallbox charging and the battery's maximum charging power. Grid protection takes precedence over automatic requests for maximum charging power; Manual wallboxes are exempt from intervention.

When readings required for control are missing or stale, use a conservative **12 A shared budget** for automatic wallbox and battery charging. Only Max and nighttime Night may use this fallback; battery-supported and solar requests pause without the required evidence. This is a cap, not permission to bypass mode conditions; Manual wallboxes remain exempt. Resume normal allocation when valid readings return.

Treat missing PV inverter power as zero, including during the day. The inverter
may stop reporting when sunlight is insufficient; all other required readings
still need to be fresh for normal allocation.

Actively refresh required device telemetry every **30 seconds**. Treat readings as stale after **60 seconds** without a valid refresh. This device-telemetry threshold does not apply to the external solar forecast.
