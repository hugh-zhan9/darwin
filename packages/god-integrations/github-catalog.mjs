import { sourceConfig } from '../../src/config.mjs';
import { GitHubSource } from '../../src/sources/github.mjs';
import { requireValue } from '../god-core/errors.mjs';
import { sourceObjectKey } from '../god-core/ownership.mjs';
import { WorkflowStore } from '../god-workflow/store.mjs';

export class GitHubCatalog {
  constructor({ config, store, provider = new GitHubSource() }) {
    this.config = config;
    this.store = new WorkflowStore(store);
    this.provider = provider;
  }

  listSources() {
    return (this.config.sources ?? []).filter(source => source.provider === 'github')
      .map(({ id, host, container, project, types, enabled, profile, account, cliPath, agent, manualOnly, trustedActors, filters }) => ({ id, host, container, project, types, enabled, profile, account, cliPath, agent, manualOnly, trustedActors, filters }));
  }

  #source(id) {
    const source = (this.config.sources ?? []).find(item => item.id === id && item.provider === 'github');
    requireValue(source, 'source_missing', 'GitHub 来源未配置。', 404);
    return sourceConfig(source, this.config.projects);
  }

  async list({ sourceId, query = '', type = 'all' }) {
    requireValue(typeof query === 'string' && ['all', 'issue', 'pr'].includes(type), 'invalid_query', 'GitHub 查询参数无效。', 400);
    const source = this.#source(sourceId);
    const types = type === 'all' ? source.types : source.types.filter(value => value === type);
    if (!types.length) return [];
    const result = await this.provider.scan({ ...source, types });
    requireValue(result.complete, 'source_incomplete', 'GitHub 需求集合读取不完整。', 502);
    const search = query.trim().toLowerCase();
    return result.items.filter(item => types.includes(item.type) && `${item.id} ${item.title} ${item.body}`.toLowerCase().includes(search))
      .map(item => ({ id: item.id, type: item.type, title: item.title, platformState: item.state, platformVersion: item.version ?? null,
        sourceKey: sourceObjectKey(source, item) }));
  }

  async preview(sourceId, objectId, type) {
    const source = this.#source(sourceId);
    requireValue(source.types.includes(type), 'invalid_source_type', '需求类型不在来源配置范围内。', 400);
    const id = String(objectId);
    requireValue(/^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id)), 'invalid_query', 'GitHub 编号无效。', 400);
    const requirement = await this.provider.read(source, id, type);
    requireValue(requirement, 'source_missing', 'GitHub 需求不存在或当前身份无法读取。', 404);
    const sourceKey = sourceObjectKey(source, requirement);
    return { projectId: source.project, sourceId, objectId: id, type, sourceKey, requirement,
      existingDeliveryId: this.store.active(sourceKey)?.id ?? null };
  }
}
