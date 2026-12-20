import { DurableObject } from "cloudflare:workers";

const PORT = 20128;

export class OmniRouteContainer extends DurableObject {
  starting;

  async fetch(request) {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });

    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";

    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");

    return this.ctx.container
      .getTcpPort(PORT)
      .fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;

    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-2",
        enableInternet: true
      });
    }

    await container.setInactivityTimeout(10 * 60 * 1000);

    const port = container.getTcpPort(PORT);
    let lastError;

    for (let i = 0; i < 180; i++) {
      try {
        const response = await port.fetch(
          "http://container/healthz",
          { signal: AbortSignal.timeout(1000) }
        );

        await response.body?.cancel();

        if (response.ok) return;

        lastError = new Error(
          `OmniRoute health check: ${response.status}`
        );
      } catch (error) {
        lastError = error;
      }

      await scheduler.wait(500);
    }

    throw new Error(
      "OmniRoute did not become ready",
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
