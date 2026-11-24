// Read-only metadata from the authenticated GitHub review endpoint. Account
// type is evidence about the GitHub identity, never about who wrote a review.
const SHA=/^[0-9a-f]{40}$/;
const OWNER=/^[a-z0-9][a-z0-9_-]{0,98}$/i;
const REPO=/^[a-z0-9_.-]{1,100}$/i;
const LOGIN=/^[a-z0-9][a-z0-9_-]{0,99}(?:\[bot\])?$/i;
const trusted=new Set(['OWNER','MEMBER','COLLABORATOR']);
const associations=new Set([...trusted,'CONTRIBUTOR','FIRST_TIMER','FIRST_TIME_CONTRIBUTOR','MANNEQUIN','NONE']);
const decisions=new Set(['APPROVED','CHANGES_REQUESTED','DISMISSED']);
const skipped=new Set(['PENDING','COMMENTED']);
const MAX_PAGES=5, PAGE_SIZE=100;
const num=n=>Number.isSafeInteger(n)&&n>0;
const account=type=>type==='User'?'human-account':type==='Bot'?'bot-account':null;
const name=value=>typeof value==='string'&&LOGIN.test(value);
const matches=(expression,value)=>typeof value==='string'&&expression.test(value);

export async function inspectDeliveryReviews({api,repo,prNumber,headSha,author}={}) {
  const parts=typeof repo==='string'?repo.split('/'):[];
  const authorName=typeof author==='string'?author:author?.login, authorId=typeof author==='object'?author?.id:undefined;
  if(typeof api!=='function'||parts.length!==2||!matches(OWNER,parts[0])||!matches(REPO,parts[1])||
     ['.','..'].includes(parts[1])||!num(prNumber)||!matches(SHA,headSha)||!name(authorName)||authorId!==undefined&&!num(authorId))
    throw new Error('Invalid GitHub pull request review evidence request.');
  const base={headSha,approvals:[],blockers:[],excluded:{self:0,untrusted:0,nonDecision:0},reviewCount:0};
  const unavailable=reason=>({...base,status:'unavailable',reason});
  let rows=[];
  const path='/repos/'+parts.map(encodeURIComponent).join('/')+'/pulls/'+prNumber+'/reviews';
  for(let page=1;page<=MAX_PAGES;page++){
    let payload;
    try{payload=await api(path+'?per_page='+PAGE_SIZE+'&page='+page);}
    catch{return unavailable('review-api-unavailable');}
    const list=Array.isArray(payload)?payload:payload?.data;
    if(!Array.isArray(list)||list.length>PAGE_SIZE)return unavailable('invalid-review-page');
    rows=rows.concat(list);
    if(list.length<PAGE_SIZE)break;
    if(page===MAX_PAGES)return unavailable('review-pagination-limit');
  }
  const ids=new Set(),byLogin=new Map(),latest=new Map();
  let unknown=false;
  base.reviewCount=rows.length;
  // GitHub returns chronological reviews; submitted time resolves review
  // drafts created earlier. Contradictory same-timestamp rows aren't guessed.
  for(const row of rows){
    if(!row||!num(row.id)||ids.has(row.id))return unavailable('review-pages-not-consistent');
    ids.add(row.id);
    if(skipped.has(row.state)){base.excluded.nonDecision++;continue;}
    if(!decisions.has(row.state)){unknown=true;continue;}
    const {user}=row;
    const self=name(user?.login)&&user.login.toLowerCase()===authorName.toLowerCase()||
      authorId!==undefined&&user?.id===authorId;
    if(self){base.excluded.self++;continue;}
    if(!associations.has(row.author_association)){unknown=true;continue;}
    if(!name(user?.login)||!num(user.id)||!account(user.type)){
      if(trusted.has(row.author_association))unknown=true;
      else base.excluded.untrusted++;
      continue;
    }
    const lower=user.login.toLowerCase(), oldId=byLogin.get(lower);
    if(oldId!==undefined&&oldId!==user.id)return unavailable('reviewer-identity-ambiguous');
    byLogin.set(lower,user.id);
    const time=typeof row.submitted_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(row.submitted_at)?
      Date.parse(row.submitted_at):NaN;
    if(!Number.isFinite(time)){unknown=true;continue;}
    const item={reviewId:row.id,reviewerId:user.id,reviewer:user.login,accountKind:account(user.type),
      association:row.author_association,state:row.state,submittedAt:row.submitted_at,
      commitSha:matches(SHA,row.commit_id)?row.commit_id:null};
    const prior=latest.get(user.id);
    if(prior&&time===prior.time&&(item.state!==prior.item.state||item.commitSha!==prior.item.commitSha||
      item.association!==prior.item.association||item.accountKind!==prior.item.accountKind)){
      return unavailable('review-order-ambiguous');
    }
    if(!prior||time>prior.time||time===prior.time&&item.reviewId>prior.item.reviewId)latest.set(user.id,{time,item});
  }
  if(unknown)return unavailable('unknown-review-evidence');
  for(const {item} of latest.values()){
    if(!trusted.has(item.association)){base.excluded.untrusted++;continue;}
    const reason=!item.commitSha?'unknown-commit':
      item.state==='DISMISSED'?'dismissed':item.state==='CHANGES_REQUESTED'?'changes-requested':
      item.commitSha!==headSha?'stale-approval':null;
    if(reason)base.blockers.push({...item,reason});
    else base.approvals.push(item);
  }
  const sort=(a,b)=>a.reviewerId-b.reviewerId;
  base.approvals.sort(sort);base.blockers.sort(sort);
  return {...base,status:base.blockers.length?'blocked':base.approvals.length?'approved':'pending'};
}
