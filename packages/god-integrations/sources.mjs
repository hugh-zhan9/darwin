import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { sourceObjectKey } from '../god-core/ownership.mjs';
export class RequirementSources {
  constructor(gateway) { this.g = gateway; }
  binding(id) { const source = this.g.store.sourceBinding(id); requireValue(source?.config && !source.config.configError, 'source_missing', '先在项目与连接中关联需求来源。', 404); return source; }
  async provider(id) {
    const source = this.binding(id), provider = this.g.workitems.providers[source.config.provider];
    requireValue(provider, 'source_unavailable', '需求来源适配器不可用。', 503);
    let auth;try{auth=await provider.authenticate(source.config);}catch(error){if(error.code==='identity_changed')this.g.workitems.authenticationConflict(source.id,source);if(error.code==='identity_unverified')throw new WorkbenchError('auth_required','需求来源登录尚未有效，请在项目与连接中检查本机登录。',401);throw error;}
    if(auth.host.toLowerCase()!==source.config.host.toLowerCase()||auth.account!==source.config.account)this.g.workitems.authenticationConflict(source.id,source);
    requireValue(auth.host.toLowerCase() === source.config.host.toLowerCase() && auth.account === source.config.account, 'identity_changed', '需求来源登录身份已变化，请重新核对连接。');
    return { source, provider };
  }
  async list(id, query = '') {
    const { source, provider } = await this.provider(id);
    const result = await provider.scan(source.config);
    requireValue(result.complete, 'source_incomplete', '需求集合读取不完整，未展示为完整结果。', 502);
    requireValue(this.binding(id).bindingRevision === source.bindingRevision, 'stale_action', '读取期间来源配置已变化。');
    return result.items.filter(item => `${item.id} ${item.title}`.toLowerCase().includes(query.toLowerCase())).map(item => ({ id: item.id, type: item.type, title: item.title, platformState: item.state, platformVersion: item.version ?? null, sourceKey: sourceObjectKey(source.config, item) }));
  }
  async read(id, objectId, type, {contentOnly=false}={}) {
    const { source, provider } = await this.provider(id);
    requireValue(source.config.types.includes(type), 'invalid_source_type', '需求类型不在配置范围内。', 400);
    const fact = await provider.read(source.config, objectId, type, {contentOnly:contentOnly&&source.config.provider==='meegle'});
    requireValue(fact, 'source_missing', '需求不存在或当前身份无法读取。', 404);
    requireValue(typeof fact.title === 'string' && typeof fact.body === 'string' && fact.id === objectId && fact.type === type, 'source_invalid', '需求响应身份或正文无效。', 502);
    const current = this.binding(id);
    requireValue(current.bindingRevision === source.bindingRevision && current.authGeneration === source.authGeneration, 'identity_changed', '读取期间来源身份已变化。');
    return { source, fact, sourceKey: sourceObjectKey(source.config, fact) };
  }
}
