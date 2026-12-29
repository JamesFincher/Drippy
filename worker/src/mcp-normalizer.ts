export interface NormalizedMcpEnvelope {
  normalizedBody: string;
  innerMethod: string | null;
  innerPath: string | null;
  innerPayload: string | null;
  effectiveDryRun: boolean;
}

const TOOL_ROUTES = new Map<string, { method: string; pathTemplate: string }>([
  ["drippy_health", { method: "GET", pathTemplate: "/health" }],
  ["drippy_openapi", { method: "GET", pathTemplate: "/openapi.json" }],
  ["drippy_llms_txt", { method: "GET", pathTemplate: "/llms.txt" }],
  ["drippy_agent_card", { method: "GET", pathTemplate: "/.well-known/agent.json" }],
  ["drippy_list_tasks", { method: "GET", pathTemplate: "/v1/tasks" }],
  ["drippy_create_task", { method: "POST", pathTemplate: "/v1/tasks" }],
  ["drippy_get_task", { method: "GET", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_patch_task", { method: "PATCH", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_delete_task", { method: "DELETE", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_agent_execute", { method: "POST", pathTemplate: "/v1/agents/execute" }],
]);

/**
 * Normalizes standard MCP JSON-RPC 2.0 requests (`id` absent for notifications,
 * null, string, or finite number; `params.arguments` as an object) into the typed
 * envelope decoded by Blood WASM, enforcing monotonic `dry_run`.
 */
export function normalizeMcpRequest(
  rawBody: string,
  outerDryRun: boolean
): NormalizedMcpEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      normalizedBody: rawBody,
      innerMethod: null,
      innerPath: null,
      innerPayload: null,
      effectiveDryRun: outerDryRun,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      normalizedBody: JSON.stringify({
        jsonrpc: "",
        id: null,
        id_is_number: false,
        is_notification: false,
        id_invalid: true,
        params_invalid: false,
        method: "",
        params: null,
      }),
      innerMethod: null,
      innerPath: null,
      innerPayload: null,
      effectiveDryRun: outerDryRun,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(obj, "id");
  const idVal = obj.id;
  let idStr: string | null = null;
  let idIsNumber = false;
  let idInvalid = false;
  const isNotification = !hasId;

  if (hasId) {
    if (idVal === null) {
      idStr = null;
    } else if (typeof idVal === "number" && Number.isFinite(idVal)) {
      idStr = String(idVal);
      idIsNumber = true;
    } else if (typeof idVal === "string") {
      idStr = idVal;
    } else {
      idInvalid = true;
    }
  }

  const method = typeof obj.method === "string" ? obj.method : "";
  const hasParams = Object.prototype.hasOwnProperty.call(obj, "params") && obj.params !== undefined;
  const paramsIsObject =
    hasParams && obj.params !== null && typeof obj.params === "object" && !Array.isArray(obj.params);
  const paramsInvalid = hasParams && !paramsIsObject;
  const rawParams = paramsIsObject ? (obj.params as Record<string, unknown>) : null;

  if (!rawParams) {
    return {
      normalizedBody: JSON.stringify({
        jsonrpc: typeof obj.jsonrpc === "string" ? obj.jsonrpc : "",
        id: idStr,
        id_is_number: idIsNumber,
        is_notification: isNotification,
        id_invalid: idInvalid,
        params_invalid: paramsInvalid,
        method,
        params: null,
      }),
      innerMethod: null,
      innerPath: null,
      innerPayload: null,
      effectiveDryRun: outerDryRun,
    };
  }

  const toolName = typeof rawParams.name === "string" ? rawParams.name : null;
  const uri = typeof rawParams.uri === "string" ? rawParams.uri : null;
  let taskId = typeof rawParams.task_id === "string" ? rawParams.task_id : null;
  let innerDryRun = rawParams.dry_run === true;
  let fields = typeof rawParams.fields === "string" ? rawParams.fields : null;
  let tokenBudget =
    typeof rawParams.token_budget === "number" && Number.isFinite(rawParams.token_budget)
      ? Math.min(0xffffffff, Math.max(0, Math.floor(rawParams.token_budget)))
      : null;
  let argumentsJson =
    typeof rawParams.arguments_json === "string" ? rawParams.arguments_json : null;

  // Standard MCP clients send `params.arguments` as a JSON object; reject non-object arguments cleanly
  const hasArguments =
    Object.prototype.hasOwnProperty.call(rawParams, "arguments") &&
    rawParams.arguments !== undefined;
  let argsInvalid = false;
  if (hasArguments) {
    if (
      rawParams.arguments === null ||
      typeof rawParams.arguments !== "object" ||
      Array.isArray(rawParams.arguments)
    ) {
      argsInvalid = true;
    } else {
      const argsObj = { ...(rawParams.arguments as Record<string, unknown>) };
      if (typeof argsObj.task_id === "string") {
        taskId = argsObj.task_id;
        delete argsObj.task_id;
      }
      if (typeof argsObj.dry_run === "boolean") {
        if (argsObj.dry_run) innerDryRun = true;
        delete argsObj.dry_run;
      }
      if (typeof argsObj.fields === "string") {
        fields = argsObj.fields;
        delete argsObj.fields;
      }
      if (typeof argsObj.token_budget === "number" && Number.isFinite(argsObj.token_budget)) {
        tokenBudget = Math.min(0xffffffff, Math.max(0, Math.floor(argsObj.token_budget)));
        delete argsObj.token_budget;
      }
      argumentsJson = JSON.stringify(argsObj);
    }
  }

  const effectiveDryRun = outerDryRun || innerDryRun;
  const normalized = {
    jsonrpc: typeof obj.jsonrpc === "string" ? obj.jsonrpc : "",
    id: idStr,
    id_is_number: idIsNumber,
    is_notification: isNotification,
    id_invalid: idInvalid,
    params_invalid: argsInvalid,
    method,
    params: {
      name: toolName,
      uri,
      arguments_json: argumentsJson ?? "{}",
      task_id: taskId,
      dry_run: effectiveDryRun,
      fields,
      token_budget: tokenBudget,
    },
  };

  let innerMethod: string | null = null;
  let innerPath: string | null = null;
  const rt = method === "tools/call" && toolName ? TOOL_ROUTES.get(toolName) : undefined;
  if (rt) {
    innerMethod = rt.method;
    innerPath = rt.pathTemplate.replace("{task_id}", taskId || "");
  }

  return {
    normalizedBody: JSON.stringify(normalized),
    innerMethod,
    innerPath,
    innerPayload: argumentsJson ?? "{}",
    effectiveDryRun,
  };
}
