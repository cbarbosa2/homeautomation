import * as client from "prom-client";
import { type MetricInfo, METRICS } from "./metrics.ts";
import { logWarn } from "../logger.ts";

export class PrometheusMetrics {
  private register: client.Registry;

  private counters: Map<string, client.Counter> = new Map();
  private gauges: Map<string, client.Gauge> = new Map();
  private histograms: Map<string, client.Histogram> = new Map();

  constructor() {
    this.register = new client.Registry();
    this.setupDefaultMetrics();
  }

  private setupDefaultMetrics(): void {
    client.collectDefaultMetrics({
      register: this.register,
      prefix: "",
    });

    Object.values(METRICS.COUNTERS).forEach((counter) => {
      this.createCounter(
        counter.name,
        counter.description,
        "labels" in counter ? [...counter.labels] : [],
      );
    });

    Object.values(METRICS.GAUGES).forEach((gauge) => {
      this.createGauge(
        gauge.name,
        gauge.description,
        "labels" in gauge ? [...gauge.labels] : [],
      );
    });
  }

  getRegister(): client.Registry {
    return this.register;
  }

  createCounter(
    name: string,
    help: string,
    labelNames: string[] = [],
  ): client.Counter {
    const counter = new client.Counter({
      name: name,
      help,
      labelNames,
      registers: [this.register],
    });

    this.counters.set(name, counter);
    return counter;
  }

  createGauge(
    name: string,
    help: string,
    labelNames: string[] = [],
  ): client.Gauge {
    const gauge = new client.Gauge({
      name: name,
      help,
      labelNames,
      registers: [this.register],
    });

    this.gauges.set(name, gauge);
    return gauge;
  }

  createHistogram(
    name: string,
    help: string,
    labelNames: string[] = [],
    buckets?: number[],
  ): client.Histogram {
    const histogramConfig = {
      name: name,
      help,
      labelNames,
      registers: [this.register],
      ...(buckets && { buckets }),
    };

    const histogram = new client.Histogram(histogramConfig);

    this.histograms.set(name, histogram);
    return histogram;
  }

  incrementCounter(
    counterKey: keyof typeof METRICS.COUNTERS,
    labels?: Record<string, string | number>,
  ): void {
    const counterInfo = METRICS.COUNTERS[counterKey];
    const counter = this.counters.get(counterInfo.name);
    if (!counter) {
      logWarn(`Counter '${counterInfo.name}' not found`);
      return;
    }

    if (labels) {
      counter.inc(labels);
    } else {
      counter.inc();
    }
  }

  incrementErrorCounter(errorType: string): void {
    this.incrementCounter("ERRORS", { type: errorType });
  }

  setGauge(
    gaugeInfo: MetricInfo,
    value: number,
    labels?: Record<string, string | number>,
  ): void {
    const gauge = this.gauges.get(gaugeInfo.name);
    if (!gauge) {
      logWarn(`Gauge '${gaugeInfo.name}' not found`);
      return;
    }

    if (labels) {
      gauge.set(labels, value);
    } else {
      gauge.set(value);
    }
  }

  recordMqttConnection(connected: boolean): void {
    this.setGauge(METRICS.GAUGES.MQTT_CONNECTION_STATUS, connected ? 1 : 0);
  }

  recordMqttMessage(direction: "received" | "sent"): void {
    const metricKey: keyof typeof METRICS.COUNTERS =
      direction === "received"
        ? "MQTT_MESSAGES_RECEIVED"
        : "MQTT_MESSAGES_SENT";
    this.incrementCounter(metricKey);
  }
}
