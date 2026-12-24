// AIR-1084 (ADR 0293): the operators and detailed diagnostics of `/mcp/ops`. Each is the `/mcp` tool under its own name: the same definition (schema and annotations) and the same
// `mcpCallTool` branch, so every guard stays in one place. The `/mcp` cut release must keep those definitions and branches reachable when it drops them from the `/mcp` list.
const OPS_TOOLS=[
 'discovery_workflow_rollover','epg_workflow_rollover','person_search_index_operator',
 'prediction_queue_overview','prediction_pending','prediction_film_diagnostics',
 'epg_status','epg_pipeline_status','ratings_sync_status','feature_flags','film_localization_diagnose',
 // Not carried over once their removal condition of ADR 0293 is shown; it is not yet.
 'watchlist_membership_operator','producer_chain_operator',
];
mcpPublish('/mcp/ops',{
 instructions:'feature_flags, epg_status, epg_pipeline_status, ratings_sync_status, prediction_queue_overview, prediction_pending, prediction_film_diagnostics and film_localization_diagnose only read. discovery_workflow_rollover, epg_workflow_rollover, person_search_index_operator, watchlist_membership_operator and producer_chain_operator are owner-only operators: read their status or dry_run mode first; a write needs confirmGo, the pins that mode returned and a separate owner GO.',
 tools:OPS_TOOLS.map(name=>({
  definition:MCP_TOOLS.find(tool=>tool.name===name),
  handler:(args,{env,execution,protocolVersion})=>mcpCallTool({name,arguments:args},protocolVersion,env,execution),
 })),
});
