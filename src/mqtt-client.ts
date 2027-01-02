import mqtt from "mqtt";
import type { MqttClient as MqttClientType } from "mqtt";
import {
  MQTT_BROKER_URL,
  MQTT_CLIENT_ID,
  MQTT_PASSWORD,
  MQTT_USERNAME,
} from "./constants.ts";
import type { PrometheusMetrics } from "./prometheus/prometheus.ts";
import { logError, logInfo, logWarn } from "./logger.ts";

export class MqttClient {
  private client: MqttClientType | null = null;
  private isConnected = false;
  private topicHandlers = new Map<
    string,
    (topic: string, data: unknown) => void
  >();
  private metrics: PrometheusMetrics;

  constructor(
    metrics: PrometheusMetrics,
    private readonly unavailable: () => void,
  ) {
    this.metrics = metrics;
  }

  async connect(): Promise<void> {
    logInfo(`🔌 Connecting to MQTT broker: ${MQTT_BROKER_URL}`);

    return await new Promise((resolve, reject) => {
      const client = mqtt.connect(MQTT_BROKER_URL, {
        clientId: MQTT_CLIENT_ID,
        username: MQTT_USERNAME,
        password: MQTT_PASSWORD,
        reconnectPeriod: 5000,
        connectTimeout: 30000,
      });
      this.client = client;

      client.on("connect", () => {
        logInfo("✅ Connected to MQTT broker");
        this.isConnected = true;
        this.metrics.recordMqttConnection(true);
        resolve();
      });

      client.on("error", (error) => {
        logError("❌ MQTT connection error:", error);
        reject(error);
      });

      client.on("close", () => {
        this.isConnected = false;
        this.unavailable();
      });

      client.on("offline", () => {
        this.unavailable();
        logWarn("⚠️ MQTT client offline");
        this.isConnected = false;
        this.metrics.recordMqttConnection(false);
      });

      client.on("reconnect", () => {
        logInfo("🔄 Reconnecting to MQTT broker...");
      });

      client.on("message", (topic, message) => {
        this.handleMessage(topic, message.toString());
      });
    });
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    if (client && this.isConnected) {
      return await new Promise((resolve) => {
        client.end(false, {}, () => {
          logInfo("📤 Disconnected from MQTT broker");
          this.isConnected = false;
          resolve();
        });
      });
    }
  }

  private requireConnectedClient(): MqttClientType {
    const client = this.client;
    if (!client || !this.isConnected) {
      throw new Error("MQTT client not connected");
    }
    return client;
  }

  async subscribe(topic: string): Promise<void> {
    const client = this.requireConnectedClient();

    return await new Promise((resolve, reject) => {
      client.subscribe(topic, (error) => {
        if (error) {
          logError(`❌ Failed to subscribe to ${topic}:`, error);
          reject(error);
        } else {
          logInfo(`📥 Subscribed to topic: ${topic}`);
          resolve();
        }
      });
    });
  }

  async publish(
    topic: string,
    message: string,
    retain = false,
    log = false,
  ): Promise<void> {
    const client = this.requireConnectedClient();

    return await new Promise((resolve, reject) => {
      client.publish(topic, message, { retain }, (error) => {
        if (error) {
          logError(`❌ Failed to publish to ${topic}:`, error);
          reject(error);
        } else {
          this.metrics.recordMqttMessage("sent");
          if (log) {
            logInfo(`📤 Published to ${topic}: ${message}`);
          }
          resolve();
        }
      });
    });
  }

  private handleMessage(topic: string, message: string): void {
    try {
      const data = JSON.parse(message);
      this.processMessage(topic, data);
    } catch {
      this.processMessage(topic, message);
    }
  }

  private findHandler(
    topic: string,
  ): ((topic: string, data: unknown) => void) | undefined {
    const exactHandler = this.topicHandlers.get(topic);
    if (exactHandler) return exactHandler;

    for (const [pattern, handler] of this.topicHandlers) {
      if (this.matchesTopic(pattern, topic)) return handler;
    }

    return undefined;
  }

  private processMessage(topic: string, data: unknown): void {
    const handler = this.findHandler(topic);
    if (!handler) {
      logInfo(`🔄 No handler for topic ${topic}:`, data);
      return;
    }

    this.metrics.recordMqttMessage("received");
    handler(topic, data);
  }

  getConnectionStatus(): boolean {
    return this.isConnected;
  }

  async publishJson(
    topic: string,
    data: Record<string, unknown>,
    retain = false,
  ): Promise<void> {
    const message = JSON.stringify(data);
    await this.publish(topic, message, retain);
  }

  /**
   * Add a handler for a specific topic or topic pattern
   * @param topicPattern - Topic string or pattern with wildcards (+ for single level, # for multi-level)
   * @param handler - Function to handle messages for this topic
   */
  addTopicHandler(
    topicPattern: string,
    handler: (topic: string, data: unknown) => void,
  ): void {
    this.topicHandlers.set(topicPattern, handler);
    logInfo(`📋 Added handler for topic pattern: ${topicPattern}`);
  }

  /**
   * Remove a handler for a specific topic pattern
   * @param topicPattern - Topic pattern to remove handler for
   */
  removeTopicHandler(topicPattern: string): boolean {
    const removed = this.topicHandlers.delete(topicPattern);
    if (removed) {
      logInfo(`🗑️ Removed handler for topic pattern: ${topicPattern}`);
    }
    return removed;
  }

  /**
   * Subscribe to a topic and add a handler in one call
   * @param topic - Topic to subscribe to
   * @param handler - Handler function
   */
  async subscribeWithHandler(
    topic: string,
    handler: (topic: string, data: unknown) => void,
  ): Promise<void> {
    this.addTopicHandler(topic, handler);
    await this.subscribe(topic);
  }

  /**
   * Check if a topic pattern matches an actual topic
   * Supports MQTT wildcards: + (single level) and # (multi-level)
   */
  private matchesTopic(pattern: string, topic: string): boolean {
    // Convert MQTT wildcards to regex
    const regexPattern = pattern
      .replace(/\+/g, "[^/]+") // + matches any single level
      .replace(/#/g, ".*"); // # matches any number of levels

    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(topic);
  }
}
