#!/usr/bin/env node
// The `pico` command.

// node:sqlite warns that it is experimental on every start; Pico depends on it knowingly. Drop that one warning before
// anything loads it (commands are imported dynamically below, after this runs).
const printWarning = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /SQLite/.test(warning.message)) return;
  for (const listener of printWarning) listener(warning);
});

const USAGE = `Usage: pico <command>

  dev [dir] [--no-tui] [--model provider/id] [--storage path]
                     Chat with the agent in dir (default: .), restarting it when its files change;
                     --no-tui keeps plain lines in a terminal (they are the default when piped)
  serve [dir] [--port 3000] [--host 127.0.0.1] [--model provider/id] [--storage path]
                     Serve the agent's HTTP API; set PICO_TOKEN to require a bearer token
  doctor [dir] [--live] [--model provider/id] [--storage path]
                     Check the agent's configuration and say how to fix each problem;
                     --live also makes one tiny real model call (costs a few tokens)
  new <dir>          Create an agent project in dir
  login [provider]   Sign in to a model provider and save the credential
  logout <provider>  Remove a saved credential
  status             List saved credentials
  help               Show this help`;

async function main([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case 'dev':
      return (await import('./dev.ts')).devCommand(args);
    case 'serve':
      return (await import('./serve.ts')).serveCommand(args);
    case 'doctor':
      return (await import('./doctor.ts')).doctorCommand(args);
    case 'new':
      return (await import('./new.ts')).newCommand(args);
    case 'login':
      return (await import('./login.ts')).loginCommand(args[0]);
    case 'logout':
      return (await import('./login.ts')).logoutCommand(args[0]);
    case 'status':
      return (await import('./login.ts')).statusCommand();
    case undefined:
    case 'help':
    case '--help':
    case '-h': {
      const login = await import('./login.ts');
      console.log(`${USAGE}\n\nCredentials are saved in ${login.credentialsPath()}.\n${login.loginHelp()}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run "pico help".`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
