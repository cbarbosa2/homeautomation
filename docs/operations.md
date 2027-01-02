# Configuration and monitoring

## Configuration

Use [.env.example](../.env.example) as the configuration template; [constants.ts](../src/constants.ts) defines application defaults.

The service and BMW setup use Node's native environment loader to read `.env` from the working directory. Existing process environment variables take precedence. A missing file is allowed during loading; other loading errors stop startup. BMW setup still requires a writable `.env` to save its results.

| Variable | Purpose |
| --- | --- |
| `MQTT_BROKER_URL` | MQTT broker URL. |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | MQTT credentials. |
| `MQTT_CLIENT_ID` | Base client identifier; a timestamp is appended. |
| `HTTP_PORT` | HTTP server port; defaults to 1881. |
| `CONTROL_PATH` | Optional single URL path segment (letters, digits, `-`, `_`) gating dashboard mode controls and write APIs (`/<CONTROL_PATH>`, `POST /<CONTROL_PATH>/api/wallbox-charge-mode`, `POST /<CONTROL_PATH>/api/trigger`). When unset or empty, controls remain enabled at `/`. |
| `POWER_CONTROL_ENABLED` | Set to `true` to publish generated wallbox and battery power commands; otherwise those commands are logged only. Scheduled minimum-SOC updates are separate and still publish. |
| `FORECAST_SOLAR_API_KEY`, `VICTRON_API_KEY` | Solar forecast API credentials. |
| `VICTRON_PORTAL_ID` | Required Victron portal ID used in MQTT topics; a single topic segment without wildcards. |
| `VICTRON_INSTALLATION_ID` | Required positive decimal VRM installation ID used for forecast API requests. |
| `JSONBIN_ID` | Remote storage identifier for persisted charge modes and charger preference. |
| `JSONBIN_ACCESS_KEY` | JSONBin access key with Bins Read and Update permissions. |
| `JSONBIN_MASTER_KEY` | JSONBin master key; preferred for writes to disable versioning on public bins. Reads prefer the access key. |
| `BMW_CARDATA_CLIENT_ID` | Owner API client ID from the BMW CarData portal. Optional until BMW setup is complete. |
| `BMW_CARDATA_VIN`, `BMW_CARDATA_CONTAINER_ID` | Filled by `npm run bmw:setup` after owner authorization; enable startup and half-hourly vehicle SOC reads. |
| `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET` | Tesla Fleet API application credentials from `developer.tesla.com`. |
| `TESLA_VIN` | Filled by `npm run tesla:setup` after owner authorization; enables startup and half-hourly Tesla SOC reads. |
| `TESLA_DOMAIN` | Public domain serving `/.well-known/appspecific/com.tesla.3p.public-key.pem` and `/api/tesla/callback` (defaults to `solar.carlosb.com`). |
| `TESLA_FLEET_API_BASE` | Regional Tesla Fleet API base URL (defaults to EU `https://fleet-api.prd.eu.vn.cloud.tesla.com`). |

`HTTP_TIMEOUT` remains in the configuration but is not used by current request code. Logging settings are listed in `.env.example`.

Store both Victron identifiers in the ignored `.env` file, never in tracked source or documentation. They have no defaults; missing or invalid values stop startup before network connections. The portal ID and numeric installation ID are separate values. On `bee.local`, configuration lives in `/home/carlos/homeautomation/.env`; keep it owned by `carlos` with mode `0600`. Configure both identifiers before deploying code that requires them. Environment changes take effect on the next service start.

## BMW CarData setup

Set `BMW_CARDATA_CLIENT_ID` in the ignored `.env` file and subscribe that client to **CarData API** in the BMW customer portal. Run `npm run bmw:setup` from the repository root. Open the verification URL printed by the command and authorize the device using the displayed code. The setup command selects the only PRIMARY vehicle on the account, creates or reuses a container for `vehicle.drivetrain.electricEngine.charging.level`, `vehicle.powertrain.electric.battery.stateOfCharge.displayed`, and `vehicle.drivetrain.batteryManagement.header`, saves the VIN and container ID in `.env`, and stores rotating tokens in the ignored `.bmw-cardata-tokens.json` file. If there is more than one PRIMARY vehicle, set `BMW_CARDATA_VIN` in `.env` before rerunning setup. Keep both files private with mode `0600`.

Restart the service after setup. It reads the three SOC fields on startup and every half hour at minutes 05 and 35, selecting the valid value with the most recent BMW timestamp. It exposes the SOC at `/api/bmw-soc`, in the dashboard, and as `bmw_i3_soc` with `bmw_i3_soc_timestamp_seconds`. The timestamp is essential because vehicle updates can lag behind API polling. An SOC reading no more than 90 minutes old stops the inside wallbox at 90% in Sun, Reserve, Battery and Night modes. Missing or older readings allow charging under the usual mode rules. Max and Manual are unaffected. If the refresh token expires after prolonged downtime, rerun setup to authorize again. See the [BMW CarData integration guide](https://bmw-cardata.bmwgroup.com/customer/public/api-documentation).

Run setup on each host where the service will read BMW data. The deployment scripts do not transfer `.env` or `.bmw-cardata-tokens.json`; on `bee.local`, set the client ID in `/home/carlos/homeautomation/.env` and run `npm run bmw:setup` from `/home/carlos/homeautomation`. The setup script is not part of normal service startup.

## Tesla Fleet API setup

1. Create an application at [developer.tesla.com](https://developer.tesla.com):
   - **Allowed Origin URL:** `https://solar.carlosb.com`
   - **Allowed Redirect URI:** `https://solar.carlosb.com/api/tesla/callback`
   - **Allowed Returned URL** (if requested): `https://solar.carlosb.com`
   - **Scopes:** Select only **Vehicle Information** (`vehicle_device_data`).
   - **Billing:** Configure a pre-tax monthly billing limit (for example `$0` or `$5`) to stay within Tesla's $10/month free credit.
2. Deploy the service so `https://solar.carlosb.com` is serving `/.well-known/appspecific/com.tesla.3p.public-key.pem` and `/api/tesla/callback`.
3. Set `TESLA_CLIENT_ID` and `TESLA_CLIENT_SECRET` in `/home/carlos/homeautomation/.env` (with mode `0600`) and run `npm run tesla:setup` from `/home/carlos/homeautomation`.
4. The setup script generates a `prime256v1` EC key pair (`.tesla-private-key.pem` mode `0600`, `.tesla-public-key.pem` mode `0644`), verifies the public key is reachable at `https://solar.carlosb.com/.well-known/appspecific/com.tesla.3p.public-key.pem`, registers the partner domain with Tesla's EU Fleet API, guides you through browser OAuth authorization, stores rotating tokens in `.tesla-fleet-tokens.json` (`0600`), and saves `TESLA_VIN` in `.env`.
5. Restart the service (`sudo systemctl restart homeautomation`).

The service polls Tesla on startup and every half hour at minutes 05 and 35. It checks `/api/1/vehicles/{vin}` first and only fetches `charge_state` when `state === "online"`, so it never wakes a sleeping vehicle and retains the last observed SOC while asleep. It exposes the reading at `/api/tesla-soc`, on the Outside wallbox row in the dashboard, and as `tesla_soc` with `tesla_soc_timestamp_seconds`. Keep `.env`, `.tesla-private-key.pem`, and `.tesla-fleet-tokens.json` private with mode `0600`.

## Monitoring

With the default port:

- Dashboard: <http://localhost:1881/>
- Home battery readings: <http://localhost:1881/api/battery>
- Daily solar forecasts: <http://localhost:1881/api/solar-forecasts>
- Prometheus metrics: <http://localhost:1881/metrics>
- Health: <http://localhost:1881/health>

The health endpoint returns `OK`; it does not verify MQTT connectivity or external services. Metrics include process metrics, MQTT message counts and connection status, errors, and device/energy telemetry. Charge-mode gauges use 1=Manual, 2=Sun, 3=Reserve, 4=Battery, 5=Night and 6=Max. Definitions are in [metrics.ts](../src/prometheus/metrics.ts); registration is in [prometheus.ts](../src/prometheus/prometheus.ts).

The Home Energy dashboard displays current home battery SOC and minimum SOC,
wallbox mode controls, vehicle SOC, daily solar forecasts, and a compact
Automation list of scheduled jobs (cron expressions in UTC). When `CONTROL_PATH`
is configured in `.env` (for example generated with `openssl rand -hex 12`),
`GET /` serves a read-only dashboard displaying current charge modes as plain
labels without mode controls or the Automation panel, while `GET /<CONTROL_PATH>`
serves the interactive dashboard including mode controls and the Automation panel
(with `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, and
a dynamic `/<CONTROL_PATH>/site.webmanifest` so mobile "Add to Home Screen"
shortcuts open directly in control mode). In that mode, `POST /api/wallbox-charge-mode`,
`POST /api/battery-full-charge`, and `POST /api/trigger` return `404` and require
the `/<CONTROL_PATH>` prefix.
`GET /api/battery` returns
`{ "soc": 72, "minSoc": 30, "discharge": { "state": "available", "reason": "SOC is above minimum SOC + 4 percentage points; discharge is assumed available. Charging remains subject to mode and power limits." }, "targetFullCharge": { "enabled": false, "active": false } }`.
`POST /api/battery-full-charge` (or `POST /<CONTROL_PATH>/api/battery-full-charge`
when `CONTROL_PATH` is set) accepts `{ "enabled": true | false }` to arm or cancel
the in-memory evening 100% SOC target; `GET /` shows its read-only status when
`CONTROL_PATH` is configured, while `/<CONTROL_PATH>` includes the toggle button.
SOC values come from validated control telemetry, with each value
independently `null` when missing, invalid, disconnected, or more than 60 seconds
old. The response is not cached. The dashboard polls battery readings every ten
seconds after the preceding request completes and shows unavailable values on
refresh failure. These values are read-only; wallbox mode and priority changes
still require pressing Set.

The battery panel displays the lowest minimum and highest maximum cell voltages
observed over the last 12 hours, with two decimal places and a V suffix. Each
extreme includes its captured pack name (for example `Pack-03#`) and observation
date and time, including seconds, in Europe/Lisbon. Equal extreme values use the
most recent observation. Timestamps represent MQTT receipt time, not device time.

`GET /api/battery` returns unrounded `minCellVoltage` and `maxCellVoltage`, their
associated `minVoltagePackName` and `maxVoltagePackName`, and ISO timestamps
`minCellVoltageAt` and `maxCellVoltageAt`. Pack names preserve the complete text
received from `battery/512/System/MinVoltageCellId` and `MaxVoltageCellId`.
Voltage and pack topics arrive separately; each voltage captures the latest
corresponding valid pack received within the preceding 60 seconds. Later pack
updates do not change historical observations. A missing pack name remains
`null` without hiding the voltage or timestamp.

The rolling window includes observations exactly 12 hours old. Missing voltages
and timestamps are `null` when the window has no valid samples. Malformed
messages and MQTT disconnects retain history until it expires; disconnects clear
current pack readings. History lives in memory, so after restart the window
contains only observations collected since startup. Display readings are requested
every 30 seconds and the dashboard refreshes every ten seconds. These historical
values do not affect charging telemetry validity or live Prometheus voltage gauges.

The Battery support indicator reports Available, Blocked or Unknown, with an
explanation. Available means SOC is strictly above minimum SOC + 4 percentage
points; it is an assumption of discharge availability, not observed discharge
or a promise that a wallbox can charge. Reserve margins, charger eligibility,
priority and power limits still apply. At or below the margin, the indicator is
Blocked. Invalid control telemetry or a controller evaluation older than 60
seconds produces Unknown. The display does not initiate control actions.

## Automation telemetry and timing

Control readings are refreshed every 30 seconds using explicit empty MQTT reads
on `R/<VICTRON_PORTAL_ID>/<path>`. The exact list is in
[device-topics.ts](../src/device-topics.ts): grid power, battery power/SOC,
minimum SOC and maximum charge power, both PV sources, and each wallbox's power,
status, SetCurrent and StartStop. The same topic definitions drive notification subscriptions and refreshes through
[device-telemetry.ts](../src/device-telemetry.ts). Startup installs physical event
consumers and awaits subscription acknowledgements before scheduling refresh or
control; subscription failures reach normal startup failure handling. Keepalive
and explicit read publication do not renew measurement timestamps.
Missing, malformed, nonfinite, or more than 60-second-old readings are unavailable.
Missing PV inverter power counts as zero at any hour, since the inverter may not
report when sunlight is insufficient. A broker disconnect invalidates all control
readings immediately. Allocation uses
one 12 A budget until required readings return, with eligible Max/nighttime Night wallboxes ahead of battery. Solar and battery-supported requests require fresh evidence.
Mode conditions still apply and Manual loads are never controlled.

Automatic increases reserve capacity until fresh device settings and measured
power confirm reductions. This includes pending starts and battery limits;
charging can remain paused while acknowledgements are unavailable. Reductions
bypass smoothing; wallbox increases use the minimum target over 15 control ticks.
The single-phase power model uses the existing installation convention of 240 V,
rounding current and battery limits down. Grid measurements include Manual loads.
Solar availability is bounded by total AC/DC PV and the energy balance
`automatic wallbox power + signed battery power - grid import`, so grid-funded
battery charging is not reused as solar surplus.

Battery-supported modes assume discharge is available strictly above minimum
SOC + 4 percentage points. They start one EV at 10 A and increase by whole amps
after fresh device settings, charging status and positive measured power confirm
the preceding command. Power need not match nominal 240 V watts. Battery and
battery-supported Reserve target measured battery discharge up to 6000 W,
including household and Manual demand, rather than grid import below 100 W.
Remaining discharge headroom is added to reserved nominal current; lower
measured EV watts during voltage changes or ramp-up do not alone reduce current.
Sun and daytime Night's above-95% exception retain the below-100 W target;
ordinary Sun targets zero. The 30-second inverter response window begins at the first
nonzero built startup allocation, excluding smoothing and reservation waits;
repeated commands do not renew it. Low import during the car's initial ramp does
not end the startup window early. In Battery and Reserve, import alone does not
reduce current while the battery is discharging. Their watchdog starts when
fresh grid import exceeds 1000 W with no discharge: lower import does not reset
it, but any measured negative battery power does. After more than 30 seconds
without discharge, fresh import above 1000 W stops that wallbox and starts its
15-minute retry delay. Unchanged or stale evidence cannot establish a failure;
ending the attempt or changing mode discards its watchdog. The existing 28 A
installation protection still applies.

There are no learned ceilings or failure baselines. After a power-related stop,
the affected wallbox waits 15 minutes before another battery-supported start;
the other wallbox and genuine solar charging remain eligible. Each failed retry
starts a new delay. Telemetry interruptions and priority changes retain deadlines;
selected mode changes and service restarts clear them. SOC, vehicle and telemetry
eligibility stops do not create a retry delay. Normal allocation, command
confirmation and increase smoothing still apply when the delay expires. See
[automation rules](automation-rules.md#battery-support-regulation). Real inverter
response times and retained 15-tick increase smoothing need observation after deployment; automated validation uses
simulated devices and never sends hardware commands.

SOC actions run at Lisbon 22:01 and 08:00, including DST. The evening job uses
tomorrow's date-specific forecast (Forecast.Solar first, falling back to
Victron, each valid when fetched within six hours) and current battery SOC
(falling back to 10% when unavailable or invalid). When no valid forecast is
available, it publishes the seasonal floor (30% from October 15 through
February, otherwise 10%) once on the first failure and retries every five
minutes until Lisbon 00:01 (inclusive). Restarting discards retries and does not
catch up missed actions. Forecast fetching remains hourly.

### Device protocol assumptions

[Victron's MQTT protocol](https://github.com/victronenergy/dbus-flashmq/blob/master/README.md)
documents explicit reads for static settings.
[EV charger status definitions](https://github.com/victronenergy/node-red-contrib-victron/blob/master/src/services/services.json)
identify 8–14 as faults. Unknown/reserved states and RFID waiting cannot authorize
charging. Connected/waiting, low-SOC and power/phase transition states may retain
eligibility. Full and disconnected
vehicles cannot charge but retain their saved preference, regaining priority when
eligible.

The existing battery output is `Settings/CGwacs/MaxChargePower`, in watts;
zero is a bounded limit (the unrestricted setting is -1), as represented in
[Victron's settings schema](https://github.com/victronenergy/venus-docker/blob/master/settings.xml).
Victron's device definitions mark this legacy control as unused with DVCC enabled.
DVCC is disabled on this installation (confirmed by the operator), so this control
applies. A received
settings echo alone is not evidence of physical curtailment. No live hardware
commands are part of automated validation.

Charge-mode commands apply immediately and give that charger priority, even when
the mode is unchanged. Dashboard dropdowns prepare a selection; press Set to apply
it and claim priority. The dashboard reports success only after JSONBin confirms
both modes and preference were saved; failures show that mode and priority may
revert after restart. On each page load, a Priority badge identifies the preferred
charger using `GET /api/wallbox-charge-mode`, which returns `Inside` and `Outside`
mode values plus `preferredLocation` (`"Inside"` or `"Outside"`). This response is
not cached. The badge is refreshed after Set attempts, including failed saves,
because runtime priority may already have changed. This refresh does not alter
pending dropdown selections. Priority indicates preference when eligible, even
if that charger is currently disconnected or Manual.
The saved `preferredWallboxLocation` uses numeric locations
(0 Inside, 1 Outside); absent or invalid preference defaults to Inside. Startup
restoration does not change preference based on mode-loading order.
Physical switch save failures are logged. Writes are serialized and pending writes
are drained during graceful shutdown. Requests time out after 30 seconds.
Configure a JSONBin credential in the service's `.env` before restarting; the bin
ID alone does not authorize writes. See the [JSONBin update API](https://jsonbin.io/api-reference/bins/update).

Settings writes send `X-Bin-Versioning: false` to avoid exhausting bin versions.
Public bins require the master key to honor this header. Configure
`JSONBIN_MASTER_KEY` for public bins; existing history is not deleted.

## Mode numbers and physical controls

The API and saved settings use numeric values directly, without a compatibility
field or automatic migration. On deployment, **manually reselect both modes**.
Existing clients, cached dashboards and monitoring labels must adopt these meanings:

| Stored/API number | Previous meaning | New meaning |
| --- | --- | --- |
| 1 | Off | Manual |
| 2 | Sun Only | Sun |
| 3 | ESS Only | Reserve |
| 4 | Night | Battery |
| 5 | On | Night |
| 6 | Manual | Max |

For example, POST `/api/wallbox-charge-mode` with
`{ "location": "Inside", "value": 4 }` selects Battery and claims priority.
GET returns the selected numeric modes and preferred location; temporary pauses
do not alter these settings. There is no public Off option; use Manual for user
control or select a suitable automatic policy.

| Click count | Down | Up |
| --- | --- | --- |
| 1 | Reserve (3) | Battery (4) |
| 2 | Sun (2) | Night (5) |
| 3 | Manual (1) | Max (6) |

Inside down/up use event IDs 0/1; outside down/up use 3/2. The separate 6 A
wallbox-current gesture selects Manual and resets the current setting to 7 A.
Every mode selection, including repeated selections, claims priority.

## Deployment and rollback

The Linux service uses Node.js 26.13 or newer in the 26.x line, with compiled ESM at `dist/src/bootstrap.js`. npm and development dependencies are needed when building on the host; systemd executes the compiled JavaScript directly. Upgrading a developer machine's Node installation does not update `bee.local`.

### Host setup

1. Install the required Node.js version and npm using your host's trusted package source. The service requires `/usr/bin/node`; verify `/usr/bin/node --version`, `node --version`, and `npm --version` as `carlos`. If Node is installed elsewhere, change `ExecStart` and both deployment scripts together. A shell-only version manager does not configure systemd.
2. Place the repository at `/home/carlos/homeautomation`. Keep the host's `.env` and rotating BMW token files owned by `carlos` with mode `0600`; do not replace them with local copies.
3. Run `npm ci` and `npm run build` as `carlos` from the repository root. Both commands must succeed before startup. Builds require development dependencies, so do not use `npm ci --omit=dev` for this workflow.
4. Install the unit with `sudo cp homeautomation.service /etc/systemd/system/`, run `sudo systemctl daemon-reload`, and enable and start it with `sudo systemctl enable --now homeautomation`. Node runs the precompiled entrypoint without npm or compiler access at service startup.

### Deploying updates

Record the running Git revision, or back up the source tree for a local-copy deployment. Back up the installed systemd unit before changing it. Stop the service before replacing its source or dependencies.

The deployment scripts validate locally, check both remote Node binaries and the installed systemd unit, stop the service, update source, install locked dependencies, build remotely, and start only after success. The local-copy script preserves the existing build timestamp; Git deployment refreshes it. Failure after stopping leaves the service stopped for operator recovery.

Check `systemctl status homeautomation`, `journalctl -u homeautomation`, `/health`, the dashboard, and `/metrics` on the configured HTTP port. Confirm MQTT connection status and telemetry freshness. A successful health response only checks HTTP. Do not run a second instance against the same installation during verification.

### Rollback

Stop the service, restore the recorded source revision/tree, then rerun `npm ci` and `npm run build` before starting. Never restart against a partially built output directory. If the systemd unit changed, restore its backup and run `sudo systemctl daemon-reload` before starting.

Keep the host's current `.env` and BMW tokens; do not restore old rotating tokens. Verify the journal, HTTP endpoints, MQTT connection, and telemetry again.

When rolling back across the mode renumbering, manually reselect both wallbox
modes under the old numbering too; saved numbers are not translated.

## Solar forecast comparison

The Solar forecast panel compares Forecast.Solar and Victron for today and the
next three Europe/Lisbon dates. Paired bars share a kWh scale; hover, focus or tap
for exact values. Victron uses VRM's combined `solar_yield_forecast` (`type=forecast`).
Missing values appear as gaps; zero is a valid forecast. Each source displays its
last successful update time. Provider failures retain the previous dated snapshot;
values do not shift into a different date as midnight passes.

`GET /api/solar-forecasts` returns `timeZone: "Europe/Lisbon"`, `updatedAt` with
nullable `forecastSolar` and `victron` ISO timestamps, and four `days`, each with
`date`, `forecastSolarWh` and `victronWh`. Energy values are in Wh and independently
`null` when missing, negative or nonfinite. The endpoint reads cached snapshots,
performs no external requests, and sends `Cache-Control: no-store`. The dashboard
refreshes every minute after the previous request completes. Failed dashboard
requests clear the chart and retry automatically. The application owns one dated forecast module shared by this endpoint and the
Minimum SOC task. It explicitly starts a nonblocking refresh after MQTT and HTTP
startup and retains the hourly schedule. Startup, manual and scheduled triggers
coalesce while a refresh is running; each caller awaits that same refresh.
Forecast.Solar and then Victron are fetched sequentially. A provider failure logs
an error, retains that source's snapshot and does not prevent the other provider
attempt; handled provider failures still count as a completed task. Empty successful
results replace that source's snapshot. Individual impossible ISO forecast dates
are skipped; malformed top-level responses retain the previous snapshot.

The overnight target prefers Forecast.Solar for the exact required date and
falls back to Victron when Forecast.Solar is missing, invalid, or stale,
requiring the chosen provider's snapshot to be fetched no more than six hours
ago and not in the future. Display retention does not apply that freshness
cutoff. Existing target calculations are unchanged.

Forecast metrics deliberately retain their existing meaning: `ess_solar_forecast`
with source `solarForecast` uses day indices 0–3 relative to Lisbon at fetch time,
with zero for missing dates. Source `victron` uses provider-order indices and
JS numeric coercion, even for values rejected by the dated display.
Previously emitted longer-index series are not removed by shorter responses.
Metric write failures do not roll back already accepted dated snapshots. Changing
these positional metric semantics is separate from dated forecast ownership.

## Charger status display

The Inside and Outside dashboard rows show live device-reported charger status.
`GET /api/wallbox-status` returns `{ "Inside": { "status": 0 }, "Outside": { "status": 2 } }`,
where each status is a Victron numeric code or independently `null` when missing,
invalid, disconnected from MQTT, or more than 60 seconds old. Code 0 means the
vehicle is disconnected, not unavailable telemetry. Codes 8–14 display as
`Fault (code N)`. The endpoint sends `Cache-Control: no-store` and makes no device
requests. The dashboard loads immediately and refreshes ten seconds after each
request completes. Failed refreshes clear both labels to `Status unavailable`
and retry automatically. This display does not affect charging controls.
