import React,{useEffect,useState} from 'react';
import DOMPurify from 'dompurify';
let engine,sequence=0;
async function renderer(){
 if(!engine)engine=import('mermaid').then(({default:mermaid})=>{
  mermaid.initialize({startOnLoad:false,securityLevel:'strict',htmlLabels:false,flowchart:{htmlLabels:false},maxTextSize:50000,maxEdges:500,fontFamily:'sans-serif',secure:Object.keys(mermaid.mermaidAPI.defaultConfig)});
  return mermaid;
 });
 return engine;
}
export function diagramImage(svg){
 const clean=DOMPurify.sanitize(svg,{USE_PROFILES:{svg:true,svgFilters:true},FORBID_TAGS:['foreignObject','script','iframe','image','a'],FORBID_ATTR:['href','xlink:href']});
 const doc=new DOMParser().parseFromString(clean,'image/svg+xml');
 if(doc.querySelector('parsererror')||doc.documentElement.localName!=='svg')throw Error('图表没有生成有效的 SVG。');
 return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(clean);
}
export async function renderDiagram(source){
 if(source.length>50000)throw Error('图表源码超过 50,000 字符，请拆成较小的图表。');
 const mermaid=await renderer(),container=document.createElement('div');container.className='mermaid-measure';document.body.append(container);
 try {const {svg}=await mermaid.render('god-diagram-'+(++sequence),source,container);return diagramImage(svg);}
 finally {container.remove();}
}
export function MermaidDiagram({source}){
 const[result,setResult]=useState(null),[scale,setScale]=useState(100);
 useEffect(()=>{let live=true;setScale(100);renderDiagram(source).then(image=>{if(live)setResult({source,image});}).catch(error=>{if(live)setResult({source,error:String(error.message??error).slice(0,1200)});});return()=>{live=false;};},[source]);
 const current=result?.source===source?result:null;
 return <figure className="mermaid-diagram" aria-label="Mermaid 图表"><div className="row between"><strong>图表</strong>{current?.image&&<div className="row"><button type="button" disabled={scale<=50} onClick={()=>setScale(v=>v-25)}>缩小</button><span>{scale}%</span><button type="button" disabled={scale>=250} onClick={()=>setScale(v=>v+25)}>放大</button><button type="button" onClick={()=>setScale(100)}>还原</button></div>}</div>{!current&&<p role="status">正在渲染图表…</p>}{current?.error&&<p className="alert" role="alert">图表渲染失败：{current.error}</p>}{current?.image&&<div className="mermaid-viewport"><img src={current.image} alt="Mermaid 图表" style={{width:scale+'%'}}/></div>}<details open={!!current?.error}><summary>查看图表源码</summary><pre><code>{source}</code></pre></details></figure>;
}
