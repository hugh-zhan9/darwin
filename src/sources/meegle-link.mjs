const check=(ok)=>{if(!ok)throw Object.assign(new Error('飞书工作项链接尚未通过来源核验。'),{code:'source_link_unverified'});};
const segment=value=>{check(typeof value==='string'&&value.length>0&&!/[\\/?#\u0000-\u001f]/.test(value)&&!['.','..'].includes(value));return encodeURIComponent(value).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());};
/** Called only after this execution context has successfully read the same work item. */
export async function requirementLink(provider,s,id,type){
 const host=s.host.toLowerCase().replace(/\.$/,'');check(['project.feishu.cn','meegle.com','project.larksuite.com'].includes(host)&&s.types.includes(type)&&/^[1-9][0-9]*$/.test(id));
 const result=await provider.business(s,'project','search',{project_key:s.container,page_num:1});
 check(Array.isArray(result?.projects)&&result.projects.length===1&&result.projects[0].project_key===s.container&&result.pagination?.has_more===false);
 const simple=result.projects[0].simple_name,url='https://'+host+'/'+[simple,type,'detail',id].map(segment).join('/');
 const decoded=await provider.command(s,['url','decode','--url',url]);
 check(decoded?.url_kind==='workitem_detail'&&decoded.host?.toLowerCase().replace(/\.$/,'')===host&&decoded.simple_name===simple&&decoded.work_item_type===type&&String(decoded.work_item_id)===id);
 return url;
}
