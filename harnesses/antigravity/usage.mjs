// The CLI reports cumulative usage across model turns and, when resuming, may
// continue a previous counter. Only per-step input belongs in contextTokens.
const count=value=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
const read=u=>count(u?.cache_read_tokens??u?.cache_read_input_tokens??u?.cached_tokens);
const written=u=>count(u?.cache_creation_input_tokens??u?.cache_write_tokens);
const input=u=>count(u?.input_tokens)+read(u)+written(u);
const total=u=>count(u?.total_tokens)||input(u)+count(u?.output_tokens);

export function usageTracker(){
 let latest,explicit=0,lowestTotal=Infinity;
 const steps=[];
 function add(usage,final=false){
  if(!usage)return;
  explicit=count(usage.context_tokens??usage.last_step_input_tokens??usage.current_context_tokens)||explicit;
  const cumulative=total(usage);
  if(!cumulative)return;
  lowestTotal=Math.min(lowestTotal,cumulative);
  latest=usage;
  const sum=input(usage);
  if(!final&&sum&&steps.at(-1)!==sum)steps.push(sum);
 }
 function summarize(previous,turns){
  if(!latest)return explicit?{contextTokens:explicit}:{};
  // A reset may already have caught up with the old counter by the final event.
  const baseline=lowestTotal>=total(previous)?previous:null;
  const delta=(current,prior)=>current>=prior?current-prior:current;
  const metrics={
   input_tokens:delta(count(latest.input_tokens),count(baseline?.input_tokens)),
   output_tokens:delta(count(latest.output_tokens),count(baseline?.output_tokens)),
   cache_read_tokens:delta(read(latest),read(baseline)),
   cache_creation_input_tokens:delta(written(latest),written(baseline)),
   total_tokens:delta(total(latest),total(baseline)),
  };
  let prior=input(baseline),peak=0;
  for(const sum of steps){
   peak=Math.max(peak,delta(sum,prior));
   prior=sum;
  }
  // A final summary can cover many missing step events. Do not take the
  // remainder of that summary as a single large context.
  const mean=Math.round(input(metrics)/Math.max(1,count(turns)));
  const contextTokens=explicit||(steps.length>=2&&peak?peak:mean);
  return {contextTokens,total:metrics};
 }
 return {add,summarize,get latest(){return latest;}};
}
