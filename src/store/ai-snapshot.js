function text(value){return String(value ?? "").trim();}
function number(value,fallback=0){if(value===undefined||value===null||value==="")return fallback;const parsed=Number(value);return Number.isFinite(parsed)?parsed:fallback;}
function parsePayloadJson(value,fallback={}){try{const parsed=JSON.parse(String(value||"null"));return parsed&&typeof parsed==="object"?parsed:fallback;}catch{return fallback;}}
function aiProviderRow(row = {}) {
  const config = parsePayloadJson(row.config_json, {});
  return {
    ...config,
    id: text(row.id),
    name: text(row.name),
    protocol: text(row.protocol),
    baseUrl: text(row.base_url),
    enabled: Boolean(number(row.enabled)),
    apiKeyConfigured: Boolean(number(row.api_key_configured)),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at)
  };
}

function aiModelRow(row = {}) {
  const config = parsePayloadJson(row.config_json, {});
  return {
    ...config,
    providerId: text(row.provider_id),
    modelId: text(row.model_id),
    uniqueId: text(row.unique_id),
    name: text(row.name),
    capabilities: parsePayloadJson(row.capabilities_json, []),
    source: text(row.source),
    healthStatus: text(row.health_status),
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : number(row.latency_ms),
    lastCheckedAt: text(row.last_checked_at)
  };
}

function aiConversationRow(row = {}) {
  return {
    id: text(row.id), title: text(row.title), pinned: Boolean(number(row.pinned)),
    createdBy: text(row.created_by), createdAt: text(row.created_at), updatedAt: text(row.updated_at), expiresAt: text(row.expires_at)
  };
}

function aiMessageRow(row = {}) {
  return {
    id: text(row.id), conversationId: text(row.conversation_id), role: text(row.role),
    content: parsePayloadJson(row.content_json, {}), providerId: text(row.provider_id), modelId: text(row.model_id), createdAt: text(row.created_at)
  };
}

function aiReminderRow(row = {}) {
  return {
    id: text(row.id), fingerprint: text(row.fingerprint), type: text(row.type), severity: text(row.severity), status: text(row.status),
    entityType: text(row.entity_type), entityId: text(row.entity_id), title: text(row.title), message: text(row.message),
    target: parsePayloadJson(row.target_json, {}), period: text(row.period), detectedAt: text(row.detected_at),
    lastSeenAt: text(row.last_seen_at), resolvedAt: text(row.resolved_at)
  };
}

function readAiSnapshot(db,rows,asOf=new Date().toISOString()){
  const time=Date.parse(asOf);if(!Number.isFinite(time))throw new Error("AI snapshot date is invalid");
  const now=new Date(time).toISOString(),cutoff=new Date(time-90*86400000).toISOString();
      return {
        providers: rows(db, "SELECT * FROM ai_provider_profile ORDER BY id").map(aiProviderRow),
        models: rows(db, "SELECT * FROM ai_model ORDER BY provider_id, model_id").map(aiModelRow),
        routes: rows(db, "SELECT * FROM ai_task_route ORDER BY task").map((row) => ({
          task: text(row.task),
          primaryModelId: text(row.primary_model_id),
          fallbackModelIds: parsePayloadJson(row.fallback_json, []),
          updatedAt: text(row.updated_at)
        })),
        conversations: rows(db, "SELECT * FROM ai_conversation WHERE expires_at >= $now ORDER BY updated_at DESC", { $now: now }).map(aiConversationRow),
        messages: rows(db, "SELECT m.* FROM ai_message m JOIN ai_conversation c ON c.id = m.conversation_id WHERE c.expires_at >= $now ORDER BY m.created_at", { $now: now }).map(aiMessageRow),
        toolExecutions: rows(db, "SELECT t.* FROM ai_tool_execution t LEFT JOIN ai_conversation c ON c.id=t.conversation_id WHERE t.created_at >= $cutoff AND (t.conversation_id IS NULL OR c.expires_at >= $now) ORDER BY t.created_at", { $cutoff: cutoff, $now: now }).map((row) => ({
          id:text(row.id),conversationId:text(row.conversation_id),messageId:text(row.message_id),toolName:text(row.tool_name),status:text(row.status),input:parsePayloadJson(row.input_json, {}),output:parsePayloadJson(row.output_json, {}),actor:text(row.actor),createdAt:text(row.created_at)
        })),
        reminders: rows(db, "SELECT * FROM ai_reminder WHERE last_seen_at >= $cutoff ORDER BY last_seen_at DESC", { $cutoff: cutoff }).map(aiReminderRow),
        documents: rows(db, "SELECT * FROM ai_document_job WHERE expires_at >= $now ORDER BY created_at DESC", { $now: now }).map((row) => ({
          id: text(row.id), fileName: text(row.file_name), fileHash: text(row.file_hash), fileType: text(row.file_type), status: text(row.status),
          result: parsePayloadJson(row.result_json, {}), createdBy: text(row.created_by), createdAt: text(row.created_at), updatedAt: text(row.updated_at), expiresAt: text(row.expires_at)
        })),
        generatedFiles: rows(db, "SELECT * FROM ai_generated_file WHERE created_at >= $cutoff ORDER BY created_at DESC", { $cutoff: cutoff }).map((row) => ({
          id: text(row.id), type: text(row.type), filePath: text(row.file_path), period: text(row.period), metadata: parsePayloadJson(row.metadata_json, {}), createdBy: text(row.created_by), createdAt: text(row.created_at)
        })),
        health: rows(db, "SELECT * FROM ai_health_check WHERE checked_at >= $cutoff ORDER BY checked_at DESC", { $cutoff: cutoff }).map((row) => ({
          id: text(row.id), providerId: text(row.provider_id), modelId: text(row.model_id), checkType: text(row.check_type), status: text(row.status), latencyMs: row.latency_ms === null ? null : number(row.latency_ms), result: parsePayloadJson(row.result_json, {}), checkedAt: text(row.checked_at)
        }))
      };
}
module.exports={readAiSnapshot,aiProviderRow,aiModelRow,aiConversationRow,aiMessageRow,aiReminderRow};
