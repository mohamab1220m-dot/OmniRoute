
import { DurableObject } from "cloudflare:workers";

const APP_PORT = 20128;

// Keep the container available for up to 6 hours without requests.
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;

// Allow enough time for the first boot and database migrations.
const STARTUP_ATTEMPTS = 240;
const STARTUP_INTERVAL_MS = 1000;

export class OmniRouteContainer extends DurableObject {
  starting;

  async fetch(request) {
    try {
      await this.ensureReady();

      const url = new URL(request.url);
      url.protocol = "http:";
      url.host = "container";

      const forwarded = new Request(url, request);
      forwarded.headers.delete("host");

      return await this.ctx.container
        .getTcpPort(APP_PORT)
        .fetch(forwarded);

    } catch (error) {
      console.error("OmniRoute startup/proxy error:", error);

      return Response.json(
        {
          error: "OmniRoute is not ready",
          detail: error instanceof Error
            ? error.message
            : "Unknown error"
        },
        {
          status: 503,
          headers: {
            "Retry-After": "10"
          }
        }
      );
    }
  }

  async ensureReady() {
    this.starting ??= this.startAndWaitForPort()
      .finally(() => {
        this.starting = undefined;
      });

    await this.starting;
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;

    if (!container) {
      throw new Error("Cloudflare Container binding is missing.");
    }

    const bridgeSecret =
      this.env.OMNIROUTE_WS_BRIDGE_SECRET;

    if (!bridgeSecret) {
      throw new Error(
        "Missing Worker secret: OMNIROUTE_WS_BRIDGE_SECRET"
      );
    }

    const runtimeEnv = {
      PORT: String(APP_PORT),
      HOSTNAME: "0.0.0.0",
      DATA_DIR: "/app/data",

      OMNIROUTE_MEMORY_MB: "8192",
      REQUIRE_API_KEY: "true",

      OMNIROUTE_WS_BRIDGE_SECRET: bridgeSecret
    };

    // Optional external Redis connection.
    if (this.env.REDIS_URL) {
      runtimeEnv.REDIS_URL = this.env.REDIS_URL;
    }

    // Optional initial dashboard password.
    if (this.env.INITIAL_PASSWORD) {
      runtimeEnv.INITIAL_PASSWORD =
        this.env.INITIAL_PASSWORD;
    }

    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-4",
        enableInternet: true,
        env: runtimeEnv
      });
    }

    await container.setInactivityTimeout(
      INACTIVITY_TIMEOUT_MS
    );

    const port = container.getTcpPort(APP_PORT);
    let lastError;

    for (
      let attempt = 0;
      attempt < STARTUP_ATTEMPTS;
      attempt++
    ) {
      try {
        const response = await port.fetch(
          `http://container:${APP_PORT}/healthz`,
          {
            signal: AbortSignal.timeout(2000)
          }
        );

        await response.body?.cancel();

        if (response.ok) {
          console.log("OmniRoute is ready.");
          return;
        }

        lastError = new Error(
          `Health check returned HTTP ${response.status}`
        );

      } catch (error) {
        lastError = error;
      }

      await scheduler.wait(STARTUP_INTERVAL_MS);
    }

    throw new Error(
      "OmniRoute startup timed out.",
      { cause: lastError }
    );
  }
}

export default {
  async fetch(request, env) {
    const id = env.OMNIROUTE.idFromName("main");

    return env.OMNIROUTE.get(id).fetch(request);
  }
};
