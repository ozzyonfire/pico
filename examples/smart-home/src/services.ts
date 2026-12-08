import type { Services } from '@pico-agent/core';
import { type HomeClient, SimulatedHome } from './home.ts';

// What every tool gets as `api.services`. Supplied by startAgent({ services }).
declare module '@pico-agent/core' {
  interface Services {
    home: HomeClient;
  }
}

/** The services `pico dev` starts the agent with: a simulated home. A real deployment passes a Home Assistant client. */
export default (): Services => ({ home: new SimulatedHome() });
