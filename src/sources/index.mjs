import { GitHubSource } from './github.mjs';
import { MeegleSource } from './meegle.mjs';
import { LocalSourceProvider } from './local.mjs';

/** The runtime registration point; doctor inspects the same available adapters. */
export function createSourceProviders(options = {}) {
  return { github: new GitHubSource(options), meegle: new MeegleSource(options),
    ...(options.store ? { local: new LocalSourceProvider({ store: options.store }) } : {}) };
}
