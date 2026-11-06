// Each type retains its own authenticated selection and provider pagination.
export async function readCatalogGroups(request,scope,query,isCurrent=()=>true) {
 const groups=[];
 for(const type of scope.types){
  if(!isCurrent())break;
  try{const page=await request('/catalog/requirements',{profile:scope.profile,space:scope.space,type,query,excludeCompleted:true,relatedToMe:true});groups.push({...page,type,query});}
  catch(error){groups.push({type,query,items:[],error});}
 }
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
