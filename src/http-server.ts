import type { ForecastDisplay } from "./solar-forecasts/solar-forecasts.ts";
import type { Temporal } from "./temporal.ts";
import type { DeviceTelemetry } from "./device-telemetry.ts";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { HTTP_PORT } from "./constants.ts";
import { matchesControlPath, parseControlPath } from "./control-path.ts";
import { logError, logInfo } from "./logger.ts";
import { scheduler } from "./task-scheduler.ts";
import { globals, WallboxChargeMode, WallboxLocation } from "./globals.ts";
import type { PrometheusMetrics } from "./prometheus/prometheus.ts";
import { setChargeMode } from "./charge-mode/charge-mode-switcher.ts";
import { getVehicleSoc } from "./bmw-cardata/bmw-cardata.ts";
import {
  getTeslaSoc,
  TESLA_PUBLIC_KEY_FILE,
} from "./tesla-fleet/tesla-fleet.ts";
import { CONTROL_PATHS, wallboxPath } from "./device-topics.ts";
import { APP_TIME_ZONE, appTime, systemClock } from "./app-time.ts";

import type { BatteryDischargeStatus } from "./power-controller/battery-support-controller.ts";
import type { FullChargeTargetStatus } from "./tasks/set-soc-limit-task.ts";

export class HttpServer {
  private server: Server | null = null;
  private metrics: PrometheusMetrics;
  private readonly buildTimestamp: string;
  private readonly controlPath: string | undefined;

  constructor(
    metrics: PrometheusMetrics,
    private readonly readDischargeStatus: () => BatteryDischargeStatus,
    private readonly readForecastDisplay:
      | ((at: Temporal.Instant) => ForecastDisplay)
      | undefined,
    private readonly telemetry: Pick<DeviceTelemetry, "value" | "cellHistory">,
    controlPath?: string,
    private readonly fullChargeTarget: {
      getStatus: () => FullChargeTargetStatus;
      setEnabled: (enabled: boolean) => Promise<FullChargeTargetStatus>;
    } = {
      getStatus: () => ({ enabled: false, active: false }),
      setEnabled: async () => ({ enabled: false, active: false }),
    },
  ) {
    this.metrics = metrics;
    this.buildTimestamp = this.readBuildTimestamp();
    this.controlPath = parseControlPath(controlPath);
  }

  private readBuildTimestamp(): string {
    try {
      return readFileSync("./build-timestamp.txt", "utf8").trim();
    } catch {
      return "unknown";
    }
  }

  async start(port = HTTP_PORT): Promise<number> {
    const handler = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        [
          "/favicon.png",
          "/apple-touch-icon.png",
          "/icon-192.png",
          "/icon-512.png",
          "/site.webmanifest",
        ].includes(url.pathname)
      ) {
        try {
          const asset = await readFile(`./static${url.pathname}`);
          return new Response(request.method === "HEAD" ? null : asset, {
            headers: {
              "Content-Type": url.pathname.endsWith(".webmanifest")
                ? "application/manifest+json"
                : "image/png",
              "Cache-Control": "public, max-age=3600",
            },
          });
        } catch (error) {
          logError(`Failed to read dashboard asset: ${String(error)}`);
          return new Response("Asset not found", { status: 404 });
        }
      }

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        url.pathname === "/.well-known/appspecific/com.tesla.3p.public-key.pem"
      ) {
        return await this.handleTeslaPublicKey(request.method);
      }

      // Metrics endpoint
      if (url.pathname === "/metrics") {
        return await this.handleMetrics();
      }

      // Health check endpoint
      if (url.pathname === "/health") {
        return this.handleHealth();
      }

      // Task dashboard
      if (url.pathname === "/" && request.method === "GET") {
        return await this.handleTaskDashboard({
          controlsEnabled: this.controlPath === undefined,
          controlPrefix: "",
        });
      }

      const controlSubpath = this.matchControlSubpath(url.pathname);
      if (controlSubpath !== null) {
        const controlPrefix = `/${this.controlPath}`;
        if (controlSubpath === "/" && request.method === "GET") {
          return await this.handleTaskDashboard({
            controlsEnabled: true,
            controlPrefix,
          });
        }
        if (
          controlSubpath === "/site.webmanifest" &&
          (request.method === "GET" || request.method === "HEAD")
        ) {
          return await this.handleControlManifest(
            request.method,
            controlPrefix,
          );
        }
        if (
          controlSubpath === "/api/wallbox-charge-mode" &&
          request.method === "POST"
        ) {
          return await this.handleSetWallboxChargeMode(request);
        }
        if (
          controlSubpath === "/api/battery-full-charge" &&
          request.method === "POST"
        ) {
          return await this.handleSetBatteryFullCharge(request);
        }
        if (controlSubpath === "/api/trigger" && request.method === "POST") {
          return await this.handleTriggerTask(request);
        }
        return new Response("Not Found", { status: 404 });
      }

      // Task API endpoints
      if (url.pathname === "/api/tasks") {
        return this.handleGetTasks();
      }

      if (url.pathname === "/api/battery" && request.method === "GET") {
        return Response.json(
          {
            soc: this.telemetry.value(CONTROL_PATHS.batterySOC) ?? null,
            minSoc: this.telemetry.value(CONTROL_PATHS.batteryMinSOC) ?? null,
            discharge: this.readDischargeStatus(),
            targetFullCharge: this.fullChargeTarget.getStatus(),
            ...this.telemetry.cellHistory(),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (
        this.controlPath === undefined &&
        url.pathname === "/api/battery-full-charge" &&
        request.method === "POST"
      ) {
        return await this.handleSetBatteryFullCharge(request);
      }

      if (url.pathname === "/api/solar-forecasts" && request.method === "GET") {
        return this.handleGetSolarForecasts();
      }

      if (url.pathname === "/api/bmw-soc" && request.method === "GET") {
        const value = getVehicleSoc();
        return Response.json(
          value
            ? {
                percent: value.percent,
                observedAt: value.observedAt.toString(),
                source: value.source,
              }
            : null,
        );
      }

      if (url.pathname === "/api/tesla-soc" && request.method === "GET") {
        const value = getTeslaSoc();
        return Response.json(
          value
            ? {
                percent: value.percent,
                observedAt: value.observedAt.toString(),
              }
            : null,
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (url.pathname === "/api/tesla/callback" && request.method === "GET") {
        return this.handleTeslaCallback(url);
      }

      if (
        this.controlPath === undefined &&
        url.pathname === "/api/trigger" &&
        request.method === "POST"
      ) {
        return await this.handleTriggerTask(request);
      }

      if (url.pathname === "/api/wallbox-status" && request.method === "GET") {
        const status = (location: WallboxLocation) => ({
          status: this.telemetry.value(wallboxPath(location, "Status")) ?? null,
        });

        return Response.json(
          {
            Inside: status(WallboxLocation.Inside),
            Outside: status(WallboxLocation.Outside),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      // Wallbox charge mode API endpoints
      if (
        url.pathname === "/api/wallbox-charge-mode" &&
        request.method === "GET"
      ) {
        return this.handleGetWallboxChargeMode();
      }
      if (
        this.controlPath === undefined &&
        url.pathname === "/api/wallbox-charge-mode" &&
        request.method === "POST"
      ) {
        return await this.handleSetWallboxChargeMode(request);
      }

      return new Response("Not Found", { status: 404 });
    };

    logInfo(`🌐 HTTP server starting on port ${port}`);
    await new Promise<void>((resolve, reject) => {
      const server = createServer(
        getRequestListener(handler, { overrideGlobalObjects: false }),
      );
      this.server = server;
      const onError = (error: Error) => {
        this.server = null;
        reject(error);
      };
      server.once("error", onError);
      server.once("listening", () => {
        server.removeListener("error", onError);
        resolve();
      });
      server.listen(port);
    });
    const address = this.server?.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server has no TCP address");
    }
    logInfo(
      `📊 Metrics available at: http://localhost:${address.port}/metrics`,
    );
    logInfo(`📋 Task dashboard at: http://localhost:${address.port}/`);
    if (this.controlPath !== undefined) {
      logInfo("🔒 Dashboard controls gated behind configured CONTROL_PATH");
    }
    return address.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        server.closeAllConnections();
        logInfo("🌐 HTTP server force stopped");
      }, 5000);
      server.close((error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      });
    });
    logInfo("🌐 HTTP server stopped");
  }

  private async handleMetrics(): Promise<Response> {
    const metrics = await this.metrics.getRegister().metrics();
    return new Response(metrics, {
      headers: { "Content-Type": this.metrics.getRegister().contentType },
    });
  }

  private handleHealth(): Response {
    return new Response("OK", { status: 200 });
  }

  private async handleTeslaPublicKey(method: string): Promise<Response> {
    const { TESLA_PUBLIC_KEY_PATH } = process.env;
    const keyPath =
      TESLA_PUBLIC_KEY_PATH?.trim() || `./${TESLA_PUBLIC_KEY_FILE}`;
    try {
      const pem = await readFile(keyPath, "utf8");
      return new Response(method === "HEAD" ? null : pem, {
        headers: {
          "Content-Type": "application/x-pem-file",
          "Cache-Control": "public, max-age=3600",
        },
      });
    } catch {
      return new Response("Public key not configured", { status: 404 });
    }
  }

  private handleTeslaCallback(url: URL): Response {
    const escapeHtml = (value: string) =>
      value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");

    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description");
    const code = url.searchParams.get("code");

    let body: string;
    if (error) {
      body = `<h1>Tesla Authorization Failed</h1><p>${escapeHtml(error)}</p>${
        errorDescription ? `<p>${escapeHtml(errorDescription)}</p>` : ""
      }`;
    } else if (code) {
      body = `<h1>Tesla Authorization Complete</h1><p>Copy this page's full URL from your browser address bar and paste it into <code>npm run tesla:setup</code>.</p><p>Authorization code:</p><pre>${escapeHtml(code)}</pre>`;
    } else {
      body = `<h1>Tesla Callback</h1><p>Missing authorization code.</p>`;
    }

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Tesla OAuth Callback</title></head><body style="font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;">${body}</body></html>`;

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  private matchControlSubpath(pathname: string): string | null {
    if (this.controlPath === undefined || !pathname.startsWith("/")) {
      return null;
    }

    const slash = pathname.indexOf("/", 1);
    const segment = slash === -1 ? pathname.slice(1) : pathname.slice(1, slash);
    if (!matchesControlPath(segment, this.controlPath)) {
      return null;
    }

    return slash === -1 ? "/" : pathname.slice(slash);
  }

  private async handleControlManifest(
    method: string,
    controlPrefix: string,
  ): Promise<Response> {
    try {
      const raw = await readFile("./static/site.webmanifest", "utf8");
      const manifest = {
        ...(JSON.parse(raw) as Record<string, unknown>),
        start_url: controlPrefix,
        scope: "/",
      };
      return new Response(method === "HEAD" ? null : JSON.stringify(manifest), {
        headers: {
          "Content-Type": "application/manifest+json",
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    } catch (error) {
      logError(`Failed to read site.webmanifest: ${String(error)}`);
      return new Response("Manifest not found", { status: 404 });
    }
  }

  private async handleTaskDashboard(options: {
    controlsEnabled: boolean;
    controlPrefix: string;
  }): Promise<Response> {
    try {
      let html = await readFile("./static/index.html", "utf8");
      if (options.controlsEnabled) {
        html = html
          .replaceAll(
            /<!-- READONLY_ONLY_START -->[\s\S]*?<!-- READONLY_ONLY_END -->/g,
            "",
          )
          .replaceAll(
            /\/\* READONLY_ONLY_START \*\/[\s\S]*?\/\* READONLY_ONLY_END \*\//g,
            "",
          )
          .replaceAll(
            /<!-- CONTROL_ONLY_START -->|<!-- CONTROL_ONLY_END -->|\/\* CONTROL_ONLY_START \*\/|\/\* CONTROL_ONLY_END \*\//g,
            "",
          );
      } else {
        html = html
          .replaceAll(
            /<!-- CONTROL_ONLY_START -->[\s\S]*?<!-- CONTROL_ONLY_END -->/g,
            "",
          )
          .replaceAll(
            /\/\* CONTROL_ONLY_START \*\/[\s\S]*?\/\* CONTROL_ONLY_END \*\//g,
            "",
          )
          .replaceAll(
            /<!-- READONLY_ONLY_START -->|<!-- READONLY_ONLY_END -->|\/\* READONLY_ONLY_START \*\/|\/\* READONLY_ONLY_END \*\//g,
            "",
          );
      }

      html = html
        .replace("__BUILD_TIMESTAMP__", this.buildTimestamp)
        .replace(
          "__MANIFEST_HREF__",
          `${options.controlPrefix}/site.webmanifest?v=bcfddce63617`,
        )
        .replaceAll("__CONTROL_API_PREFIX__", options.controlPrefix);

      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
      };
      if (options.controlPrefix) {
        headers["Cache-Control"] = "no-store";
        headers["X-Robots-Tag"] = "noindex, nofollow";
      }

      return new Response(html, { headers });
    } catch (error) {
      logError(`Failed to read index.html: ${String(error)}`);
      return new Response("Dashboard not found", { status: 500 });
    }
  }

  private handleGetSolarForecasts(): Response {
    const at = systemClock();
    const today = appTime(at).toPlainDate();
    const display = this.readForecastDisplay?.(at) ?? {
      updatedAt: { forecastSolar: null, victron: null },
      days: Array.from({ length: 4 }, (_, index) => ({
        date: today.add({ days: index }),
        forecastSolarWh: null,
        victronWh: null,
      })),
    };

    return Response.json(
      {
        timeZone: APP_TIME_ZONE,
        updatedAt: {
          forecastSolar: display.updatedAt.forecastSolar?.toString() ?? null,
          victron: display.updatedAt.victron?.toString() ?? null,
        },
        days: display.days.map((day) => ({
          ...day,
          date: day.date.toString(),
        })),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  private handleGetTasks(): Response {
    const tasks = scheduler.getAllTaskInfo();
    const taskData = tasks.map((task) => ({
      name: task.name,
      type: task.type,
      schedule: task.schedule,
    }));
    return new Response(JSON.stringify(taskData), {
      headers: { "Content-Type": "application/json" },
    });
  }

  private async handleTriggerTask(request: Request): Promise<Response> {
    try {
      const body = await request.json();
      const taskName = body.taskName;
      if (!taskName) {
        return new Response(
          JSON.stringify({ success: false, error: "Missing taskName" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      const success = await scheduler.triggerTask(taskName);
      return new Response(JSON.stringify({ success }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ success: false, error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  private handleGetWallboxChargeMode(): Response {
    // Return current modes and the preference restored at startup.
    const inside =
      globals.wallboxChargeMode.get(WallboxLocation.Inside) ??
      WallboxChargeMode.Sun;
    const outside =
      globals.wallboxChargeMode.get(WallboxLocation.Outside) ??
      WallboxChargeMode.Sun;
    return Response.json(
      {
        Inside: inside,
        Outside: outside,
        preferredLocation:
          globals.preferredWallboxLocation === WallboxLocation.Outside
            ? "Outside"
            : "Inside",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  private async handleSetWallboxChargeMode(
    request: Request,
  ): Promise<Response> {
    try {
      const body = await request.json();
      const locationStr = body.location;
      const value = Number(body.value);
      let location: WallboxLocation | undefined;
      if (locationStr === "Inside") location = WallboxLocation.Inside;
      else if (locationStr === "Outside") location = WallboxLocation.Outside;
      if (
        location === undefined ||
        !Object.values(WallboxChargeMode).includes(value)
      ) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "Invalid location or value",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      await setChargeMode(this.metrics, location, value);

      return new Response(JSON.stringify({ success: true }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ success: false, error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  private async handleSetBatteryFullCharge(
    request: Request,
  ): Promise<Response> {
    try {
      const body = await request.json();
      if (typeof body?.enabled !== "boolean") {
        return Response.json(
          { success: false, error: "Invalid enabled value" },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }

      const status = await this.fullChargeTarget.setEnabled(body.enabled);
      return Response.json(
        { success: true, ...status },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      return Response.json(
        { success: false, error: String(error) },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
  }
}
