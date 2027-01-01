// AIR-1235: the MCP runner tools are retired. Tests that drive a run call the same batch API the Worker executor posts to, under the operation names below.
export const RUNNER_ROUTES={prediction_batch_start:'batch/start',prediction_batch_hold:'batch/hold',prediction_batch_submit:'batch/submit',prediction_heartbeat:'heartbeat',prediction_complete:'complete'};
// `post(route,body)` answers {status,data}. The result has the shape the tests read: `data` with `httpStatus`, and `isError` for a refusal.
export async function runnerCall(post,name,args){
 const body=name==='prediction_batch_start'?{scope:'watchlist_all',mode:'queued',...args}:args;
 const {status,data}=await post(RUNNER_ROUTES[name],body);
 const answer={httpStatus:status,...data};
 return {isError:status>=500||[400,404,409].includes(status),data:answer,text:JSON.stringify(answer)};
}
