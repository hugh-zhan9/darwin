// Each type retains its own authenticated selection and provider pagination.
export const identityFailure=error=>['identity_changed','identity_unverified','auth_required'].includes(error?.code);
export async function readCatalogGroups(request,scope,query,isCurrent=()=>true,onUpdate=()=>{},force=false,{backgroundRefresh=true}={}) {
 const groups=[],updates=[];
 let identityError;
 const publish=()=>{if(identityError)for(let i=0;i<groups.length;i++)groups[i]={type:groups[i].type,query,items:[],error:identityError};if(isCurrent())onUpdate([...groups]);};
 for(const type of scope.types){
  if(!isCurrent()||identityError)break;
  const input={profile:scope.profile,space:scope.space,type,query,excludeCompleted:true,relatedToMe:true,cached:true,refresh:force,account:scope.account,host:scope.host};
  try{
   const page=await request('/catalog/requirements',input),index=groups.length;
   const shouldRefresh=backgroundRefresh&&!force&&!!page.cache?.hit;
   groups.push({...page,type,query,refreshing:shouldRefresh});publish();
   if(shouldRefresh&&isCurrent())updates.push((async()=>{
    try{const latest=await request('/catalog/requirements',{...input,refresh:true});groups[index]={...latest,type,query};}
    catch(error){if(identityFailure(error))identityError=error;groups[index]=identityFailure(error)?{type,query,items:[],error}:{...groups[index],refreshing:false,updateError:error};}
    publish();
   })());
  }
  catch(error){if(identityFailure(error))identityError=error;groups.push({type,query,items:[],error});publish();}
 }
 await Promise.all(updates);
 return groups;
}

export function preferenceWriter(request,initial) {
 let current=initial,generation=0,pending=Promise.resolve();
 return {get current(){return current;},save(input){
  const gen=generation;
  const operation=pending.then(async()=>{
   if(gen!==generation)return null;
   try{current=await request('/catalog/preferences',{...input,revision:current.revision});return current;}
   catch(error){generation++;try{current=await request('/catalog/preferences');}catch{}throw error;}
  });
  pending=operation.catch(()=>{});return operation;
 }};
}
