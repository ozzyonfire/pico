// A simulated Home Assistant: an in-memory device registry that counts every call, so tests can tell whether a tool
// ran again after a crash. Tests never need real hardware or credentials.

export type DeviceKind = 'light' | 'thermostat' | 'sensor';

export interface DeviceState {
  readonly id: string;
  readonly name: string;
  readonly kind: DeviceKind;
  readonly state: Readonly<Record<string, string | number | boolean>>;
}

export interface HomeCalls {
  list: number;
  get: number;
  set: number;
}

export interface SimulatedHomeOptions {
  /** Called when a device read starts; lets a crash test stop the process at a known point. */
  onGet?: (id: string) => void | Promise<void>;
  /** Called when a write starts. */
  onSet?: (id: string) => void | Promise<void>;
}

/** What the agent's tools need from a home. A Home Assistant client would implement this. */
export interface HomeClient {
  list(): Promise<DeviceState[]>;
  get(id: string): Promise<DeviceState | undefined>;
  /** Must be idempotent per key: applying the same key twice changes nothing the second time. */
  setLight(id: string, on: boolean, idempotencyKey: string): Promise<DeviceState>;
}

export const DEFAULT_DEVICES: readonly DeviceState[] = [
  { id: 'light.kitchen', name: 'Kitchen light', kind: 'light', state: { on: false, brightness: 0 } },
  { id: 'light.living_room', name: 'Living room light', kind: 'light', state: { on: true, brightness: 180 } },
  { id: 'climate.hallway', name: 'Hallway thermostat', kind: 'thermostat', state: { current: 20.5, target: 21 } },
  { id: 'sensor.outdoor_temp', name: 'Outdoor temperature', kind: 'sensor', state: { value: 3.2, unit: '°C' } },
];

export class SimulatedHome implements HomeClient {
  readonly calls: HomeCalls = { list: 0, get: 0, set: 0 };
  /** Idempotency keys already applied; a repeated key is a no-op, as a real write API should make it. */
  readonly appliedKeys = new Set<string>();
  readonly #devices = new Map<string, DeviceState>();
  readonly #options: SimulatedHomeOptions;

  constructor(devices: readonly DeviceState[] = DEFAULT_DEVICES, options: SimulatedHomeOptions = {}) {
    for (const device of devices) this.#devices.set(device.id, structuredClone(device));
    this.#options = options;
  }

  async list(): Promise<DeviceState[]> {
    this.calls.list++;
    return [...this.#devices.values()].map((device) => structuredClone(device));
  }

  async get(id: string): Promise<DeviceState | undefined> {
    this.calls.get++;
    await this.#options.onGet?.(id);
    const device = this.#devices.get(id);
    return device && structuredClone(device);
  }

  async setLight(id: string, on: boolean, idempotencyKey: string): Promise<DeviceState> {
    this.calls.set++;
    await this.#options.onSet?.(id);
    const device = this.#devices.get(id);
    if (!device || device.kind !== 'light') throw new Error(`No light named ${id}`);
    if (!this.appliedKeys.has(idempotencyKey)) {
      this.appliedKeys.add(idempotencyKey);
      this.#devices.set(id, { ...device, state: { ...device.state, on, brightness: on ? 255 : 0 } });
    }
    return structuredClone(this.#devices.get(id)!);
  }
}
