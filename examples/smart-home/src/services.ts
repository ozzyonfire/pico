import type { Services } from '@pico-agent/core';
import { type AuditLog, FileAuditLog } from './audit.ts';
import { type HomeClient, SimulatedHome } from './home.ts';

// What every tool gets as `api.services`. Supplied by startAgent({ services }).
declare module '@pico-agent/core' {
  interface Services {
    home: HomeClient;
    /** Where hooks.ts records device changes. */
    audit: AuditLog;
  }
}

/**
 * The services `pico dev` starts the agent with: a simulated home, and an audit log in .pico/. A real deployment passes
 * a Home Assistant client.
 */
export default (): Services => ({ home: new SimulatedHome(), audit: new FileAuditLog('.pico/smart-home-audit.jsonl') });
