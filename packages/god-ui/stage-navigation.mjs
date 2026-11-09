export const stageNames={analyze:'分析',design:'设计',develop:'开发',verify:'代码审查',release:'发布',acceptance:'业务验证'};
export const stageTabs={
 analyze:[['current','阶段概况'],['requirement','需求原文'],['artifacts','分析结果'],['records','阶段记录']],
 design:[['current','阶段概况'],['analysis','分析依据'],['artifacts','设计方案'],['records','阶段记录']],
 develop:[['current','阶段概况'],['design','设计依据'],['artifacts','开发结果'],['changes','代码变更'],['records','阶段记录']],
 verify:[['current','阶段概况'],['checks','检查结果'],['artifacts','审查结论'],['changes','代码变更'],['records','阶段记录']],
 acceptance:[['current','阶段概况'],['business','接口与业务结果'],['artifacts','验收报告'],['records','阶段记录']],
 release:[['current','阶段概况'],['changes','代码提交'],['release','发布与验收'],['records','阶段记录']],
};
export function selectStage(stage){return{stage,tab:'current'};}
