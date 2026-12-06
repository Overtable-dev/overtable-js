/**
 * The part of OpenClaw's plugin API this plugin uses, written out here so the plugin depends on no
 * OpenClaw package. Read on 2 December 2026 in openclaw/openclaw at 28c88d31a8f780d372e82c199bec84ca2122f867:
 *
 * - src/plugins/hook-tool-context.types.ts: `PluginHookToolRequesterContext` ("Host-derived identity
 *   for the message requester that initiated a tool call": channel, accountId, senderId,
 *   senderIsOwner "True only when the host resolved the sender as an owner", roleIds, deviceId
 *   "after the Gateway verified the device signature") and `PluginHookToolContext` (requester:
 *   "Absent for non-message runs and harnesses that cannot prove requester identity. Authorization
 *   hooks should fail closed when a required field is absent."; trigger: "metadata, not authorization").
 * - src/plugins/hook-types.ts: `PluginHookBeforeToolCallEvent` (toolName, params, toolCallId) and
 *   `PluginHookAfterToolCallEvent` (toolName, params, runId, toolCallId, result, error, durationMs), an
 *   async hook with the same tool context.
 * - OpenClaw's plugins/hooks/tool-policy.md: the result (`params`, `block`, `blockReason`,
 *   `requireApproval`); "`block: true` is terminal and skips lower-priority handlers".
 * - OpenClaw's plugins/hooks/reference.md: `before_tool_call`, 15 seconds by default, "On thrown error
 *   or timeout: Block the run, tool call, or install"; "higher priorities run first".
 * - src/plugins/hooks.ts, the before_tool_call runner (`isolateEventPerHandler: true`,
 *   `mergeResults`): each handler sees a copy of the original event; `params = next.params ??
 *   acc.params`, so the last handler that returns params wins, unless an approval was already
 *   requested, which freezes the params; `block` is sticky.
 * - src/agents/tool-policy-shared.ts `normalizeToolPolicyName`: the tool name the hook sees is lower case.
 * - OpenClaw's plugins/building-plugins.md and plugins/tool-plugins.md: `api.registerTool(factory, { name })`,
 *   the factory's context (`messageChannel`, `requesterSenderId`, `sessionKey`), the manifest's
 *   `contracts.tools`, and a concrete tool's `execute(toolCallId, params, signal?)`.
 * - OpenClaw's plugins/sdk-overview.md: `api.pluginConfig` ("Plugin-specific config from
 *   plugins.entries.<id>.config"), `api.logger` (debug, info, warn, error).
 * - src/plugin-sdk/plugin-entry.ts and src/plugins/plugin-config-schema.types.ts: the entry object
 *   (id, name, description, configSchema with safeParse and jsonSchema, register).
 */

export interface ToolRequester {
  readonly channel?: string;
  readonly accountId?: string;
  readonly senderId?: string;
  readonly senderIsOwner?: boolean;
  readonly roleIds?: readonly string[];
  readonly deviceId?: string;
}

export interface ToolContext {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  abortSignal?: AbortSignal;
  toolName: string;
  toolCallId?: string;
  requester?: ToolRequester;
  trigger?: string;
}

export interface BeforeToolCallEvent {
  toolName: string;
  params: Record<string, unknown>;
  /** Host-authoritative discriminator for tools that share a name (e.g. "code_mode_exec"). */
  toolKind?: string;
  runId?: string;
  toolCallId?: string;
}

/**
 * This plugin returns a block, the very params it checked (so a rewrite by another plugin cannot
 * change what runs), or nothing. It never asks for OpenClaw's own approval.
 */
export interface BeforeToolCallResult {
  params?: Record<string, unknown>;
  block?: boolean;
  blockReason?: string;
}

/** After the tool ran: its result, or the error it ended with. */
export interface AfterToolCallEvent {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  result?: unknown;
  error?: string;
  durationMs?: number;
}

/**
 * The part of a tool factory's context the plugin reads (src/plugins/tool-types.ts at 28c88d31,
 * `OpenClawPluginToolContextBase`): `messageChannel`, `requesterSenderId` ("Trusted sender id from
 * inbound context (runtime-provided, not tool args)"), `sessionKey` and `sessionId`.
 */
export interface ToolFactoryContext {
  sessionKey?: string;
  sessionId?: string;
  messageChannel?: string;
  requesterSenderId?: string;
  senderIsOwner?: boolean;
}

/** A concrete tool, as a factory returns it: `execute(toolCallId, params, signal?)`, tool call id first (OpenClaw's plugins/tool-plugins.md). */
export interface AgentTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

export interface PluginLogger {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface PluginApi {
  pluginConfig?: Record<string, unknown>;
  logger: PluginLogger;
  on(
    hook: "before_tool_call",
    handler: (event: BeforeToolCallEvent, ctx: ToolContext) => Promise<BeforeToolCallResult | undefined> | BeforeToolCallResult | undefined,
    options?: { priority?: number },
  ): void;
  on(hook: "after_tool_call", handler: (event: AfterToolCallEvent, ctx: ToolContext) => Promise<void> | void, options?: { priority?: number }): void;
  /** OpenClaw's plugins/building-plugins.md: a factory with the runtime tool context; the tool is also declared in the manifest (`contracts.tools`). */
  registerTool(factory: (ctx: ToolFactoryContext) => AgentTool | null | undefined, options?: { name?: string }): void;
}

export interface ConfigSchema {
  safeParse(value: unknown): { success: boolean; data?: unknown; error?: { issues?: Array<{ path: Array<string | number>; message: string }> } };
  jsonSchema: Record<string, unknown>;
}

export interface PluginEntry {
  id: string;
  name: string;
  description: string;
  configSchema: ConfigSchema;
  register(api: PluginApi): void;
}
