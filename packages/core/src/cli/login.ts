// pico login / logout / status: sign in to model providers.

import { createInterface } from 'node:readline/promises';
import { builtinModels, builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { FileCredentialStore, type LoginInteraction, login } from '../credentials.ts';

const store = new FileCredentialStore();
const models = builtinModels({ credentials: store });
const oauthProviders = builtinProviders().flatMap((p) => (p.auth.oauth ? [{ id: p.id, name: p.auth.oauth.name }] : []));

export async function logoutCommand(provider: string | undefined): Promise<void> {
  if (!provider) throw new Error('Usage: pico logout <provider>');
  await models.logout(provider);
  console.log(`Removed the saved credential for ${provider}.`);
}

export async function statusCommand(): Promise<void> {
  const saved = await store.list();
  if (saved.length === 0) console.log(`No saved credentials in ${store.path}.`);
  for (const { providerId, type } of saved) console.log(`${providerId.padEnd(20)} ${type === 'oauth' ? 'signed in' : 'API key'}`);
}

export const loginHelp = () => `Providers you can sign in to:
${oauthProviders.map((p) => `  ${p.id.padEnd(20)} ${p.name}`).join('\n')}`;

export const credentialsPath = () => store.path;

export async function loginCommand(requested: string | undefined): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let providerId = requested;
    if (!providerId) {
      oauthProviders.forEach((p, i) => console.log(`  ${i + 1}. ${p.name} (${p.id})`));
      providerId = oauthProviders[Number(await rl.question(`Choose 1-${oauthProviders.length}: `)) - 1]?.id;
    }
    if (!providerId || !oauthProviders.some((p) => p.id === providerId)) {
      throw new Error(`Unknown provider "${providerId ?? ''}". Run "pico help" to see the list.`);
    }

    const interaction: LoginInteraction = {
      async prompt(prompt) {
        if (prompt.type === 'select') {
          console.log(`\n${prompt.message}`);
          prompt.options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
          const chosen = prompt.options[Number(await rl.question(`Choose 1-${prompt.options.length}: `)) - 1];
          if (!chosen) throw new Error('Invalid choice');
          return chosen.id;
        }
        return rl.question(`${prompt.message}${prompt.placeholder ? ` (${prompt.placeholder})` : ''}: `);
      },
      notify(event) {
        if (event.type === 'auth_url') console.log(`\nOpen this URL in your browser:\n${event.url}${event.instructions ? `\n${event.instructions}` : ''}`);
        else if (event.type === 'device_code') console.log(`\nOpen ${event.verificationUri} and enter the code ${event.userCode}`);
        else if ('message' in event) console.log(event.message);
      },
    };
    await login(models, providerId, interaction);
    console.log(`\nSigned in to ${providerId}. Saved to ${store.path}.`);
  } finally {
    rl.close();
  }
}
