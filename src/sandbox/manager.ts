import type { AppConfig, SandboxDriverType } from "../config.js";
import { CloudSandboxDriver } from "./cloud-driver.js";
import { DockerSandboxDriver } from "./docker-driver.js";
import { LocalSandboxDriver } from "./local-driver.js";
import type { SandboxDriver, SandboxInstance } from "./types.js";

export class SandboxManager {
  private readonly drivers: Record<SandboxDriverType, SandboxDriver>;
  private readonly instances = new Map<string, SandboxInstance>();

  constructor(private readonly config: AppConfig) {
    this.drivers = {
      local: new LocalSandboxDriver(config),
      docker: new DockerSandboxDriver(config),
      cloud: new CloudSandboxDriver(config),
    };
  }

  getDefaultDriverType(): SandboxDriverType {
    return this.config.sandboxDriver;
  }

  getDriver(type?: SandboxDriverType): SandboxDriver {
    return this.drivers[type || this.config.sandboxDriver];
  }

  async createForSession(sessionId: string, driverType?: SandboxDriverType): Promise<SandboxInstance> {
    const existing = this.instances.get(sessionId);
    if (existing) {
      return existing;
    }
    const driver = this.getDriver(driverType);
    const instance = await driver.create(sessionId);
    this.instances.set(sessionId, instance);
    return instance;
  }

  get(sessionId: string): SandboxInstance | undefined {
    return this.instances.get(sessionId);
  }

  async destroy(sessionId: string, options?: { removeFiles?: boolean }): Promise<void> {
    const instance = this.instances.get(sessionId);
    if (!instance) return;
    this.instances.delete(sessionId);
    await instance.destroy(options);
  }

  async destroyAll(): Promise<void> {
    const entries = Array.from(this.instances.entries());
    this.instances.clear();
    await Promise.allSettled(entries.map(([, instance]) => instance.destroy({ removeFiles: false })));
  }

  async healthCheckAll(): Promise<Record<SandboxDriverType, { ok: boolean; details: string }>> {
    const [local, docker, cloud] = await Promise.all([
      this.drivers.local.healthCheck(),
      this.drivers.docker.healthCheck(),
      this.drivers.cloud.healthCheck(),
    ]);
    return { local, docker, cloud };
  }
}
