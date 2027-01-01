# Architecture

The application runs as a Node.js background service compiled from TypeScript, combining MQTT device communication, scheduled automation, external API requests, and an HTTP dashboard with Prometheus metrics.

## Runtime and build

The service runs compiled ESM JavaScript on Node.js 26.13 or newer in the 26.x line. npm installs the lockfile's dependencies; `tsc` checks all source, setup scripts, and tests before emitting production code to `dist/`. Development uses `tsc-watch` with the production configuration. Tests are compiled separately to `.test-dist/` and run with Node's test runner. See [development](development.md) for commands and compiler conventions.

Node's native `process.loadEnvFile()` loads configuration before application imports. Filesystem access and process signals use Node APIs; dates and times use Node's native Temporal through the shared `src/temporal.ts` module. The dashboard remains a static HTML file served by the application. The service runs from the repository root so assets, build timestamps, environment files, and BMW tokens resolve consistently.

## Application lifecycle

[bootstrap.ts](../src/bootstrap.ts) loads `.env` before importing [main.ts](../src/main.ts). `HomeAutomationApp` loads persisted charge modes and charger preference, connects MQTT and awaits successful HTTP binding. It installs wall-switch handlers before registering telemetry notifications, awaits all subscription acknowledgements, then registers scheduled tasks. Subscription rejection follows normal startup failure handling; control and refresh intervals cannot run before readiness. SIGINT and SIGTERM stop scheduling, disconnect MQTT, shut down HTTP (forcing remaining connections closed after five seconds), and drain persistence writes. Fatal process exceptions and unhandled rejections are logged and exit unsuccessfully so systemd can restart the service.

[task-scheduler.ts](../src/task-scheduler.ts) manages intervals and cron jobs. Dynamic power control runs every second; forecast updates use cron schedules defined in `main.ts`. A UTC minute cron calls the SOC task, which evaluates Lisbon time and holds evening retries in memory. Cron expressions are evaluated in UTC by `node-cron`, with overlapping scheduled runs skipped. Interval tasks execute immediately and do not overlap while awaiting work. Stopping a task destroys its cron handle or clears its interval.

## Components

- **MQTT:** [mqtt-client.ts](../src/mqtt-client.ts) uses the npm `mqtt` package, reconnects every five seconds, publishes strings or JSON, and parses incoming JSON with a text fallback. It records connection status and message counts.
- **Device telemetry:** One application-owned [device-telemetry.ts](../src/device-telemetry.ts) instance owns notification routing, explicit refreshes, control snapshots, cell history, gauge projection and gesture forwarding. [device-topics.ts](../src/device-topics.ts) defines physical paths and roles, deriving subscriptions and refresh coverage together. Internal [control-telemetry.ts](../src/control-telemetry.ts) and [battery-cell-telemetry.ts](../src/battery-cell-telemetry.ts) retain their separate freshness and history policies. HTTP and SOC scheduling receive narrow telemetry readers; charging receives control-only snapshots. MQTT receives an injected unavailable callback: close/offline invalidate fresh control and pack associations while retaining history and gauges. [globals.ts](../src/globals.ts) retains application settings, with no duplicate device readings.
- **Power control:** [automatic-charging-cycle.ts](../src/power-controller/automatic-charging-cycle.ts) owns the complete automatic charging cycle, one persistent command builder, one shared battery-support controller, and one assumed-charged tracker. Scheduling calls its asynchronous `tick()`; overlapping triggers are skipped. Construction supplies telemetry, current-mode and charger-preference readers, a Temporal clock, an MQTT publisher, and the publication-enabled setting. Internally, [assumed-charged-tracker.ts](../src/power-controller/assumed-charged-tracker.ts) flags a wallbox as assumed charged when an automatic start attempt draws 0 W for 30 seconds, resetting on Victron status change or after 1 hour. [charge-mode-policy.ts](../src/power-controller/charge-mode-policy.ts) resolves selected modes into effective supply policies and reasons without changing preferences. [battery-support-controller.ts](../src/power-controller/battery-support-controller.ts) regulates battery-supported demand using the four-point SOC availability assumption, fresh device feedback and bounded inverter response windows. [dynamic-power-calculator.ts](../src/power-controller/dynamic-power-calculator.ts) keeps energy-balance calculations pure and allocates installation, solar and battery-supported power in eligible preferred-charger order, [command-builder.ts](../src/power-controller/command-builder.ts) smooths increases and reserves unacknowledged allocations across installation and supply constraints, and [power-controller.ts](../src/power-controller/power-controller.ts) publishes reductions before increases while rechecking live mode changes. Charger preference is persisted application settings, read on each tick, and survives cycle recreation and service restart.
- **Charge modes:** [charge-mode-switcher.ts](../src/charge-mode/charge-mode-switcher.ts) updates modes and claims charger preference on every valid command, including unchanged modes, persisting both through [persistent-storage.ts](../src/persistent-storage.ts). Modes can change through the HTTP API or wall switches. Startup restoration applies saved settings without claiming priority.
- **External APIs:** The application-owned [solar-forecasts.ts](../src/solar-forecasts/solar-forecasts.ts) module owns provider requests, retained dated snapshots, forecast metrics, six-hour forecast evidence for Minimum SOC (preferring Forecast.Solar with Victron fallback) and four-day display projections. Construction performs no network work; startup explicitly begins a nonblocking refresh, and startup, hourly and manual triggers share any in-flight refresh. The forecast module, [bmw-cardata.ts](../src/bmw-cardata/bmw-cardata.ts), [tesla-fleet.ts](../src/tesla-fleet/tesla-fleet.ts), and persistent storage use `fetch` directly. BMW CarData OAuth tokens are refreshed and stored in an ignored local file; a startup task and half-hourly cron read the vehicle SOC for display, metrics, and the inside wallbox's 90% cutoff in Sun, Reserve, Battery and Night modes. Tesla Fleet API OAuth tokens are similarly refreshed and stored in `.tesla-fleet-tokens.json`; a startup task and half-hourly cron read the vehicle SOC only while the vehicle is already online (never waking it) for display on the outside wallbox row, `/api/tesla-soc`, and Prometheus metrics. No component uses a shared HTTP client implementing timeout/retry policies.
- **Battery target:** [set-soc-limit-task.ts](../src/tasks/set-soc-limit-task.ts) calculates the evening minimum SOC and resets it in the morning, using injected SOC and date-specific forecast readers. The forecast module owns forecast freshness; the task owns scheduling, retry dates and the target calculation.
- **Logging:** [logger.ts](../src/logger.ts) writes to the console and optionally to Logflare through LogLayer; systemd captures console output in the journal.
- **HTTP and metrics:** [http-server.ts](../src/http-server.ts) uses Node HTTP with the Fetch-compatible `@hono/node-server` adapter for the dashboard, control APIs, health, and metrics. [prometheus.ts](../src/prometheus/prometheus.ts) manages the `prom-client` registry; [metrics.ts](../src/prometheus/metrics.ts) defines application metrics.

See [automation-rules.md](automation-rules.md) for intended automation behavior and [operations.md](operations.md) for configuration and monitoring.

## Automatic charging cycle verification

[Control integration tests](../src/power-controller/control-integration.test.ts) call the same `tick()` as production, using real allocation and command-building logic with controlled telemetry, a Temporal clock, and recording or failing publication adapters. They cover priority across ticks, stale-reading recovery, delayed device confirmation, Lisbon night transitions, mid-publication mode changes, failures, disabled publication, and skipped overlapping triggers. Focused policy and command-builder tests retain their distinct algorithm coverage.

Reservations advance before publication and are not rolled back on failure. Charger preference is set by mode commands rather than charging-cycle outcomes. A failed publication rejects the tick and aborts all remaining commands; a later tick can run. Disabled publication still advances smoothing and reservations while logging commands. Fresh device settings and measured power, rather than transport success, release reserved capacity. Minimum SOC scheduling, physical-switch handling, telemetry ingestion, and shutdown behavior remain separate; shutdown does not drain an in-flight cycle.

Mode changes clear obsolete increase history and pending battery startup intent. A change during
publication cancels remaining wallbox commands computed for the previous mode;
the next tick evaluates the new policy. Unconfirmed physical consumption remains
reserved, including when control passes to Manual, until fresh settings and power
allow its release. Battery-support startup and increase response windows last
30 seconds. Battery and Reserve regulate against a 6000 W shared discharge
ceiling instead of the 100 W grid target; Sun and daytime Night's full-SOC
exception retain grid regulation. A per-wallbox no-discharge watchdog starts on
fresh import above 1000 W; lower import preserves its timer and measured
discharge resets it. After more than 30 seconds without discharge, fresh import
above 1000 W forces a zero allocation for that wallbox. Watchdogs use control
observation timestamps, with independent stop intent passed to pure allocation.
Unrestricted Max and nighttime Night requests remain exempt from source budgets
while their reservations still count against limited requests; shared installation
headroom applies to all automatic commands. Power-related stops create a per-wallbox 15-minute retry deadline in
the shared battery-support controller; allocation treats waiting wallboxes as
solar-only so they cannot consume another wallbox's battery allowance. Deadlines
start from command-building stop intent, including failed or disabled publication.
Stale readings reset battery regulation intent but retain retry deadlines, as do
priority changes. Selected mode changes clear the affected wallbox's deadline.
There is no learned discharge ceiling or failure baseline. Battery regulation
state, retry deadlines and command reservations are not persisted across restart.
