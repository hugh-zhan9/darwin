import { GitHubSource } from './github.mjs';
import { MeegleSource } from './meegle.mjs';

/** The runtime registration point; doctor inspects the same available adapters. */
export function createSourceProviders(options = {}) {
  return { github: new GitHubSource(options), meegle: new MeegleSource(options) };
}
