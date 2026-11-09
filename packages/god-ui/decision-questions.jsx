import React,{useId} from 'react';

export function decisionNote(questions=[],answers={},note=''){
 const rows=[];
 for(const q of questions){
  const answer=answers[q.id],options=q.options??[];
  const value=answer?.choice==='custom'||!options.length?answer?.text:Number.isInteger(answer?.choice)?options[answer.choice]:'';
  if(!value?.trim())return {note:'',error:'请逐题选择一个方向，或填写自定义答案。'};
  rows.push(`${q.text}\n回答：${value.trim()}`);
 }
 if(note.trim())rows.push(questions.length?`补充说明：${note.trim()}`:note.trim());
 const text=rows.join('\n\n');
 if(!text)return {note:'',error:'请填写本次决定。'};
 if(text.length>20000)return {note:'',error:'回答总长度超过 20,000 字，请精简后提交。'};
 return {note:text,error:null};
}

export function DecisionQuestions({questions=[],answers={},onChange,disabled=false}){
 const group=useId();
 return questions.map(q=>{
  const answer=answers[q.id]??{},options=q.options??[];
  const custom=answer.choice==='custom'||!options.length;
  const update=patch=>onChange(q.id,{...answer,...patch});
  return <fieldset className="decision-question" key={q.id} disabled={disabled}>
   <legend>{q.text}</legend>
   <div className="decision-options">
    {options.map((option,index)=><label className="decision-option" key={index}><input type="radio" name={`${group}-${q.id}`} checked={answer.choice===index} onChange={()=>update({choice:index})}/><span>{option}</span></label>)}
    {options.length>0&&<label className="decision-option"><input type="radio" name={`${group}-${q.id}`} checked={custom} onChange={()=>update({choice:'custom'})}/><span>自定义输入</span></label>}
   </div>
   {custom&&<label className="decision-custom">{options.length?'你的答案':'请输入答案'}<textarea value={answer.text??''} onChange={e=>update({choice:'custom',text:e.target.value})} placeholder="填写你的决定或其他处理方式"/></label>}
  </fieldset>;
 });
}
