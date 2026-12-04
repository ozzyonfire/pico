import type { HomeClient } from './home.ts';

// What every tool gets as `api.services`. Supplied by startAgent({ services }).
declare module '@pico-agent/core' {
  interface Services {
    home: HomeClient;
  }
}
