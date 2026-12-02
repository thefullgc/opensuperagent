import type { AppConfig } from "../../config.js";
import {
  BackendSelectionError,
  type BackendFactory,
  type ExecutionBackend,
} from "./types.js";

export class BackendRegistry {
  private readonly factories = new Map<string, BackendFactory>();

  register(factory: BackendFactory): void {
    this.factories.set(factory.id, factory);
  }

  create(id: string, config: AppConfig): ExecutionBackend {
    const factory = this.factories.get(id);
    if (!factory) {
      throw new BackendSelectionError({
        id,
        available: false,
        reasons: [`Execution backend ${id} is not registered`],
      });
    }
    return factory.create(config);
  }
}
