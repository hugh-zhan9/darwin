import { assertProjectRoot, useProjectTool } from './darwin-chat-tools.mjs';

const source = /^git-worktree:([^#\r\n]{1,240})#sha256:([a-f0-9]{64})$/u;
const sourceFor = (path,digest) => `git-worktree:${path}#sha256:${digest}`;

// This is a comparison of a user-selected local artifact, not a determination
// that the user's premise or reopening criterion holds.
export async function checkHistoryEvidence(root,row) {
  if (row.kind!=='history') throw new Error('只可检查未发生的历史记录。');
  const record={id:row.id,revision:row.revision,recordStatus:row.status};
  if (row.status!=='shelved') return {...record,comparison:'not_shelved'};
  const baseline=row.data.baseline.source.match(source);
  if (!baseline || baseline[0]!==row.data.baseline.source)
    return {...record,comparison:'no_tracked_baseline'};
  const [,path,baselineDigest]=baseline;
  const proof={path,baselineDigest};
  let fact;
  try {
    assertProjectRoot(root);
    ({fact}=await useProjectTool(root,'read',{path},{signal:new AbortController().signal}));
  } catch {
    return {...record,...proof,comparison:'unavailable'};
  }
  return {...record,...proof,comparison:fact.digest===baselineDigest?'unchanged':'changed',
    currentDigest:fact.digest,currentSource:sourceFor(path,fact.digest),reopenWhen:row.data.reopenWhen};
}
