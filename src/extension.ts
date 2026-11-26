import * as vscode from "vscode";
import {
  clearContextWindowRequest,
  disposeContextWindowHookBridge,
  initializeContextWindowHookBridge,
  reportProgressWithContextWindowRequest,
  reportUsageToContextWindowForRequest,
  setContextWindowOutputBufferForRequest,
} from "./contextWindowHookBridge";
import { createUsageDataParts, isInternalDataPart } from "./chatParts";
import {
  formatCacheHitRatio,
  formatUsageLogLine,
  formatUsageStatusBarText,
  formatUsageStatusBarTooltip,
  type UsageSnapshot,
} from "./usage";
import {
  fetchQuotaSnapshot,
  formatQuotaLogLine,
  formatQuotaStatusBarText,
  formatQuotaTooltip,
  formatResetCountdown as resetCountdown,
  hasQuotaSnapshot,
  type QuotaSnapshot,
} from "./quota";
import { registerResearchFeatures } from "./research";
import {
  getVisionBridge,
  isVisionBridgeEnabled,
  runVisionSetup,
  runVisionStatus,
  toggleVisionBridge,
} from "./vision/visionBridge";
import {
  collectConfiguredApiKeysFromInspect,
  hasAnyKnownApiKey,
  planApiKeyClear,
} from "./apiKeyState";
import {
  coerceByokAdoptionState,
  decideByokAdoption,
  describeApiKey,
  describeApiKeyProblem,
  fingerprintApiKey,
  formatApiKeyShape,
  initialByokAdoptionState,
  markExtensionWrite,
  markKeyForgotten,
  type ApiKeyShape,
  type ApiKeySource,
  type ByokAdoptionState,
} from "./apiKeyPolicy";
import {
  isReasoningEffort,
  resolveReasoningParams,
  describeReasoning,
  effortSchemaProperty,
  type ReasoningEffort,
} from "./reasoning";
import {
  DEFAULT_THINKING_GRANULARITY,
  ThinkingBuffer,
  createThinkingBuffer,
  isThinkingGranularity,
  type ThinkingGranularity,
} from "./thinkingBuffer";

const VENDOR = "zai";
const SECRET_KEY = "zai.apiKey";
/** globalState key holding {@link ByokAdoptionState} (fingerprints only, no key material). */
const BYOK_ADOPTION_STATE_KEY = "zai.byokAdoptionState";
const API_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
const CHAT_COMPLETIONS_URL = `${API_BASE_URL}/chat/completions`;
const MODELS_URL = `${API_BASE_URL}/models`;

let usageStatusBarItem: vscode.StatusBarItem | undefined;
let quotaStatusBarItem: vscode.StatusBarItem | undefined;
let lastQuotaSnapshot: QuotaSnapshot | undefined;
let quotaViewMode: "hourly" | "weekly" = "hourly";
let quotaRefreshTimer: ReturnType<typeof setInterval> | undefined;

type ApiRole = "user" | "assistant" | "tool";

interface ZaiModel extends vscode.LanguageModelChatInformation {
  endpointKind: "chat-completions";
}

interface ModelListResponse {
  data?: Array<{
    id?: string;
    owned_by?: string;
  }>;
}

interface ApiContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: {
    url: string;
    detail?: string;
  };
}

interface ApiMessage {
  role: ApiRole;
  content: string | null | ApiContentPart[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: OpenAiToolCall[];
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface ApiSettings {
  temperature: number;
  maxOutputTokensOverride: number;
  maxInputTokensOverride: number;
  debugReasoning: boolean;
  requestTimeout: number;
  maxRetries: number;
  /** Stream reasoning_content into chat as <think>…</think> text. */
  showThinking: boolean;
  /** Grouping of streamed reasoning: `coalesced` (few large parts) or `per-delta`. */
  thinkingGranularity: ThinkingGranularity;
  /** Emit verbose diagnostics (model advertisement, token budget, timeouts) to the output channel. */
  verboseLogs: boolean;
  /** User reasoning level (off/low/medium/high/max), translated per model generation. */
  reasoningEffort: ReasoningEffort;
}

interface BaseModelLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

interface ModelLimits extends BaseModelLimits {
  advertisedContextWindow: number;
  advertisedMaxInputTokens: number;
  advertisedMaxOutputTokens: number;
}

// Budget reserved for model output when advertising input capacity to VS Code.
// VS Code uses (advertisedMaxInputTokens) to decide when to compact conversations.
// A smaller reserve means VS Code compacts sooner, preventing context overflow.
const OUTPUT_TOKEN_RESERVE = 16384;

const DEFAULT_MODEL_LIMITS: BaseModelLimits = {
  contextWindow: 128000,
  maxOutputTokens: 128000
};

// Context window and max output tokens from official Z.AI docs:
// https://docs.bigmodel.cn/cn/guide/start/model-overview
const MODEL_LIMITS: Record<string, BaseModelLimits> = {
  // Text models — 1M context
  "glm-5.3":        { contextWindow: 1000000, maxOutputTokens: 128000 },
  "glm-5.2":        { contextWindow: 1000000, maxOutputTokens: 128000 },
  // Vision models — 1M context
  "glm-5.3-flash":  { contextWindow: 1000000, maxOutputTokens: 128000 },
  // Text models — 200K context
  "glm-5.1":        { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-5":          { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-5-turbo":    { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-4.7":        { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-4.7-flashx": { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-4.7-flash":  { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-4.6":        { contextWindow: 200000, maxOutputTokens: 128000 },
  // Text models — 128K context
  "glm-4.5":        { contextWindow: 128000, maxOutputTokens: 96000 },
  "glm-4.5-air":    { contextWindow: 128000, maxOutputTokens: 96000 },
  "glm-4.5-airx":   { contextWindow: 128000, maxOutputTokens: 96000 },
  "glm-4.5-flash":  { contextWindow: 128000, maxOutputTokens: 96000 },
  // Vision models
  "glm-5v-turbo":   { contextWindow: 200000, maxOutputTokens: 128000 },
  "glm-4.6v":       { contextWindow: 128000, maxOutputTokens: 32000 },
  "glm-4.6v-flash": { contextWindow: 128000, maxOutputTokens: 32000 },
};

const VISION_MODELS = new Set(["glm-5.3-flash", "glm-5v-turbo", "glm-4.6v", "glm-4.6v-flash"]);

/**
 * Models whose thinking cannot be disabled.
 *
 * GLM-5.3 removed `thinking.type: "disabled"` — thinking is always enabled and
 * controlled via `reasoning_effort` (`low` | `high` | `max`, server default `max`).
 * Sending `disabled`/`none` to these models makes the request FAIL.
 * https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3
 */
function isAlwaysThinkingModel(modelId: string): boolean {
  return modelId.startsWith("glm-5.3");
}

/**
 * Models that accept image input natively on the coding endpoint — image_url
 * parts are forwarded as-is (no modlens bridge needed). glm-5.3-flash is
 * natively multimodal (Z.AI 0.6.1 release notes); the -v models share the
 * multimodal API shape. If the endpoint ever rejects image_url for one of
 * these, the request retries once with images stripped (see the safety net
 * in provideLanguageModelResponse).
 */
function isNativeVisionModel(modelId: string): boolean {
  return VISION_MODELS.has(modelId);
}

const BUNDLED_MODELS = [
  // Text models — 1M context
  "glm-5.3",
  "glm-5.2",
  // Text models — 200K
  "glm-5.1",
  "glm-5",
  "glm-5-turbo",
  "glm-4.7",
  "glm-4.6",
  // Text models — 128K
  "glm-4.5",
  "glm-4.5-air",
  "glm-4.5-airx",
  "glm-4.5-flash",
  // Vision models — 1M context
  "glm-5.3-flash",
  // Vision models — 200K/128K context
  "glm-5v-turbo",
  "glm-4.6v",
  "glm-4.6v-flash"
];

type CopilotCompatibleCapabilities = vscode.LanguageModelChatCapabilities & {
  supportsToolCalling: boolean;
  supportsImageToText: boolean;
};

interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: object;
  };
}

export function activate(context: vscode.ExtensionContext) {
  ensureUsageStatusBar(context);
  ensureQuotaStatusBar(context);
  void syncExperimentalContextIndicator();

  const provider = new ZaiProvider(context);

  // Activation diagnostics — emit a startup banner to the "Z.AI" output channel
  // so users can verify the provider actually activated and registered. This is
  // the single most useful trace when Z.AI silently fails to appear in the
  // Copilot Chat model picker (see doc/vscode-128-byok-utility-model.md §8).
  // Defer to next tick so it runs after the provider is registered below.
  queueMicrotask(() => void logActivationDiagnostics(context, provider));

  context.subscriptions.push(
    vscode.lm.registerLanguageModelChatProvider(VENDOR, provider),
    vscode.commands.registerCommand("zai.manage", () => provider.manage()),
    vscode.commands.registerCommand("zai.diagnostics", () => provider.showDiagnostics()),
    vscode.commands.registerCommand("zai.setApiKey", () => provider.setApiKey()),
    vscode.commands.registerCommand("zai.quota", () => provider.showQuota()),
    vscode.commands.registerCommand("zai.toggleQuotaView", () => {
      quotaViewMode = quotaViewMode === "hourly" ? "weekly" : "hourly";
      if (lastQuotaSnapshot) {
        updateQuotaStatusBar(lastQuotaSnapshot);
      } else {
        void provider.refreshQuotaFromSecret();
      }
    }),
    vscode.commands.registerCommand("zai.setReasoningEffort", () =>
      void showReasoningEffortPicker(),
    ),
    vscode.commands.registerCommand("zai.vision.setup", () =>
      runVisionSetup(context, () => provider.refreshModels()),
    ),
    vscode.commands.registerCommand("zai.vision.status", () => runVisionStatus(context)),
    vscode.commands.registerCommand("zai.vision.toggle", () =>
      void toggleVisionBridge(() => provider.refreshModels()),
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("zai.showUsageStatusBar")) {
        resetUsageStatusBar();
      }
      if (event.affectsConfiguration("zai.showQuotaStatusBar")) {
        resetQuotaStatusBar();
      }
      if (event.affectsConfiguration("zai.quotaRefreshInterval")) {
        setupQuotaRefreshTimer(context);
      }
      if (event.affectsConfiguration("zai.experimentalContextIndicator")) {
        void syncExperimentalContextIndicator();
      }
      // Toggling the vision bridge changes the advertised imageInput capability
      // for every model — force VS Code to re-query the provider's model list.
      if (event.affectsConfiguration("zai.visionBridge.enabled")) {
        provider.refreshModels();
      }
    }),
    // Repaint the quota donut SVG immediately when the color theme changes,
    // so the chart text color stays in sync with the new background instead of
    // only refreshing on the next quota fetch / status-bar toggle.
    vscode.window.onDidChangeActiveColorTheme(() => {
      if (lastQuotaSnapshot) {
        resetQuotaStatusBar();
      }
    }),
  );

  // Initial quota fetch + periodic refresh
  void provider.refreshQuotaFromSecret();
  setupQuotaRefreshTimer(context);

  // Register Z.AI deep research features (@z-research participant + direct HTTP MCP).
  registerResearchFeatures(context);

  // VS Code 1.128 changed BYOK utility model defaults — show a one-time notice if not configured.
  checkUtilityModelConfiguration(context);

  // NOTE (0.6.4): this extension deliberately does NOT write
  // `chatLanguageModels.json`. 0.6.3 did, to "fix" the Language Models gear
  // menu, by mirroring the key into a `${input:chat.lm.secret.*}` placeholder.
  // That cannot work: VS Code resolves those placeholders from its own
  // (application-scoped) secret storage, while `context.secrets` writes the
  // extension-scoped namespace — `secret://{"extensionId":…}` instead of
  // `secret://chat.lm.secret.<hex>`. The mirrored secret was therefore
  // unreadable by VS Code, which then handed the *unresolved* value back to
  // this extension, poisoning `zai.apiKey`. Users now create the group through
  // VS Code itself ("+ Add Models…"), which is the only path that produces a
  // resolvable secret.
}

/**
 * Emit a one-shot diagnostics banner to the "Z.AI" output channel right after
 * activation. Verifies four things that historically cause "Z.AI missing from
 * the model picker" reports:
 *   1. Extension activated (this log line proves it).
 *   2. API key present in SecretStorage (without it, `provideLanguageModelChatInformation`
 *      returns `[]` and no models show up).
 *   3. Programmatic provider visible via `vscode.lm.selectChatModels({ vendor: "zai" })`.
 *   4. No leftover declarative entry in `chatLanguageModels.json` (removed in 0.4.0).
 *
 * This is non-fatal diagnostics only — failures are logged but never block activation.
 */
async function logActivationDiagnostics(
  context: vscode.ExtensionContext,
  provider: ZaiProvider,
): Promise<void> {
  try {
    const channel = vscode.window.createOutputChannel("Z.AI");
    context.subscriptions.push(channel);
    const ts = new Date().toISOString();
    const lines: string[] = [];
    lines.push(`${ts} === Z.AI activation diagnostics ===`);
    lines.push(`${ts} [activate] extension activated, vendor="${VENDOR}"`);
    lines.push(`${ts} [activate] VS Code version: ${vscode.version}`);

    const apiKey = await context.secrets.get(SECRET_KEY);
    const keyShape = describeApiKey(apiKey);
    lines.push(
      `${ts} [activate] SecretStorage "${SECRET_KEY}": ${formatApiKeyShape(keyShape)}`,
    );
    const keyProblem = describeApiKeyProblem(keyShape);
    if (keyProblem) {
      lines.push(
        `${ts} [activate] ⚠ stored key looks wrong — ${keyProblem}. ` +
          `Run 'Z.AI: Set / Update API Key' to replace it.`,
      );
    }

    // selectChatModels may return [] on the same tick activation runs because
    // VS Code has not yet queried the provider. Give it a short grace period.
    let modelCount = 0;
    for (const delayMs of [0, 500, 1500]) {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      const visible = await vscode.lm.selectChatModels({ vendor: VENDOR });
      modelCount = visible.length;
      if (modelCount > 0) break;
    }
    lines.push(
      `${ts} [activate] selectChatModels({ vendor: "${VENDOR}" }): ${modelCount} model(s) visible to VS Code`,
    );
    if (modelCount === 0 && apiKey) {
      lines.push(
        `${ts} [activate] ⚠ API key is set but VS Code still reports 0 Z.AI models. ` +
          `This usually means VS Code is holding a stale declarative registration from package.json ` +
          `contributions (removed in 0.4.0). Run 'Developer: Reload Window' to clear it. ` +
          `If the issue persists, remove the zai entry from chatLanguageModels.json.`,
      );
    }

    // Detect the "gear icon in the model picker is unresponsive" state.
    // VS Code's `workbench.action.chat.manage` (Manage Language Models) command
    // has precondition `chatIsEnabled && (entitlement || clientByokEnabled)`.
    // `chatIsEnabled` is set to true by GitHub Copilot Chat only when the user
    // is signed in. If Copilot Chat is not signed in (e.g. on a second device
    // where Settings Sync did not carry the auth state), clicking the gear
    // icon in the model picker does nothing — there is no popup, no error.
    //
    // Workaround: attempt to set `github.copilot.clientByokEnabled` context
    // key to true. VS Code exposes this via the `setContext` command which
    // third-party extensions can invoke. This satisfies the OR-branch of the
    // precondition and unlocks the Manage Models gear icon even when the user
    // is not signed in to Copilot, as long as they have at least one BYOK
    // model registered.
    //
    // Run this BEFORE flushing `lines` to the output channel so the result
    // (success or error message) appears in the same activation banner.
    if (modelCount > 0) {
      try {
        await vscode.commands.executeCommand(
          "setContext",
          "github.copilot.clientByokEnabled",
          true,
        );
        lines.push(
          `${ts} [activate] set 'github.copilot.clientByokEnabled' = true (ensures Manage Models gear icon stays clickable for BYOK users who are not signed in to Copilot)`,
        );
      } catch (setContextError) {
        const msg = setContextError instanceof Error ? setContextError.message : String(setContextError);
        lines.push(`${ts} [activate] could not set 'github.copilot.clientByokEnabled': ${msg}`);
      }
    }

    lines.push(`${ts} === end activation diagnostics ===`);
    channel.appendLine(lines.join("\n"));

    // Surface a user-visible toast ONLY when there is a clear actionable state
    // (key missing) — silent otherwise to avoid noise.
    if (!apiKey) {
      void vscode.window
        .showWarningMessage(
          "Z.AI: No API key set. Add Z.AI through Language Models ('+ Add Models…') so its models appear in Copilot Chat and stay manageable.",
          "Open Language Models",
        )
        .then((choice) => {
          if (choice === "Open Language Models") {
            void provider.openByokFlow();
          }
        });
    }
  } catch (error) {
    // Never let diagnostics crash activation.
    console.warn("[zai] activation diagnostics failed:", error);
  }
}

/**
 * VS Code 1.128 changed the default behavior for BYOK models: background
 * utility flows (chat title generation, commit messages, intent detection)
 * no longer fall back to a Copilot-provided model when BYOK is the main
 * agent. If neither `chat.utilitySmallModel` nor `chat.byokUtilityModelDefault`
 * is configured, VS Code shows:
 *   "No utility model is configured for 'copilot-utility-small' while the
 *    selected main agent model is BYOK."
 *
 * This function auto-fixes the setting on behalf of the user: it sets
 * `chat.byokUtilityModelDefault` to "mainAgent" so that VS Code reuses the
 * Z.AI BYOK model for all background utility tasks. A brief toast is shown
 * once to inform the user what was changed.
 *
 * Valid enum values (extracted from VS Code 1.128 desktop bundle):
 *   "none" (default) | "mainAgent" | "copilot"
 */
function checkUtilityModelConfiguration(context: vscode.ExtensionContext): void {
  const [major, minor] = vscode.version.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 128)) return;

  const chat = vscode.workspace.getConfiguration("chat");
  const byokDefault = chat.get<string>("byokUtilityModelDefault", "");
  const utilitySmall = chat.get<string>("utilitySmallModel", "");
  const utilityGeneral = chat.get<string>("utilityModel", "");

  // If any utility model is already explicitly configured, leave it alone.
  // Note: default value for byokUtilityModelDefault is "none" — treat that
  // the same as unconfigured so we still apply the auto-fix.
  const isConfigured =
    (byokDefault !== "" && byokDefault !== undefined && byokDefault !== "none") ||
    (utilitySmall !== "" && utilitySmall !== undefined && utilitySmall !== "Default") ||
    (utilityGeneral !== "" && utilityGeneral !== undefined && utilityGeneral !== "Default");
  if (isConfigured) return;

  // Auto-fix: write chat.byokUtilityModelDefault = "mainAgent" globally so
  // VS Code routes utility flows (titles, commit messages, intent) to the
  // user's Z.AI BYOK model instead of failing with "No utility model configured".
  // Valid enum values (verified from VS Code 1.128 source): "none" | "mainAgent" | "copilot".
  void chat
    .update("byokUtilityModelDefault", "mainAgent", vscode.ConfigurationTarget.Global)
    .then(() => {
      // Show the toast once per install so the user knows what changed.
      const NOTICE_KEY = "zai.utilityModelAutoFixed.v1128";
      if (context.globalState.get<boolean>(NOTICE_KEY)) return;
      void context.globalState.update(NOTICE_KEY, true);
      void vscode.window.showInformationMessage(
        "Z.AI: Automatically fixed VS Code 1.128 utility model setting. " +
          "Background tasks (chat titles, commit messages) now use your Z.AI model.",
      );
    });
}

function setupQuotaRefreshTimer(context: vscode.ExtensionContext): void {
  if (quotaRefreshTimer) {
    clearInterval(quotaRefreshTimer);
    quotaRefreshTimer = undefined;
  }
  const intervalMinutes = vscode.workspace
    .getConfiguration("zai")
    .get("quotaRefreshInterval", 5);
  if (intervalMinutes <= 0) return;
  const provider = new ZaiProvider(context);
  quotaRefreshTimer = setInterval(() => {
    void provider.refreshQuotaFromSecret();
  }, intervalMinutes * 60_000);
}

export async function deactivate(): Promise<void> {
  await disposeContextWindowHookBridge();
}

function ensureUsageStatusBar(
  context: vscode.ExtensionContext,
): vscode.StatusBarItem {
  if (!usageStatusBarItem) {
    usageStatusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      95,
    );
    context.subscriptions.push(usageStatusBarItem);
  }

  resetUsageStatusBar();
  return usageStatusBarItem;
}

function shouldShowUsageStatusBar(): boolean {
  return vscode.workspace
    .getConfiguration("zai")
    .get("showUsageStatusBar", true);
}

function isExperimentalContextIndicatorEnabled(): boolean {
  return vscode.workspace
    .getConfiguration("zai")
    .get("experimentalContextIndicator", false);
}

function resetUsageStatusBar(): void {
  if (!usageStatusBarItem) {
    return;
  }

  if (!shouldShowUsageStatusBar()) {
    usageStatusBarItem.hide();
    return;
  }

  usageStatusBarItem.text = "Z.AI";
  usageStatusBarItem.tooltip = "Z.AI usage summary";
  usageStatusBarItem.show();
}

function updateUsageStatusBar(
  providerDisplayName: string,
  modelId: string,
  summary: TransportRequestSummary,
): void {
  if (!usageStatusBarItem) {
    return;
  }

  if (!shouldShowUsageStatusBar()) {
    usageStatusBarItem.hide();
    return;
  }

  const usage: UsageSnapshot = {
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    totalTokens: summary.totalTokens,
    cachedTokens: summary.cachedTokens,
    finishReason: summary.finishReason,
  };
  const text = formatUsageStatusBarText(providerDisplayName, usage);

  usageStatusBarItem.text = text ?? providerDisplayName;
  usageStatusBarItem.tooltip = formatUsageStatusBarTooltip(
    providerDisplayName,
    modelId,
    usage,
  );
  usageStatusBarItem.show();
}

function ensureQuotaStatusBar(
  context: vscode.ExtensionContext,
): vscode.StatusBarItem | undefined {
  if (!quotaStatusBarItem) {
    quotaStatusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      94,
    );
    quotaStatusBarItem.command = "zai.toggleQuotaView";
    context.subscriptions.push(quotaStatusBarItem);
  }

  resetQuotaStatusBar();
  return quotaStatusBarItem;
}

function shouldShowQuotaStatusBar(): boolean {
  return vscode.workspace
    .getConfiguration("zai")
    .get("showQuotaStatusBar", true);
}

/**
 * Resolve a text color for the embedded SVG quota chart.
 *
 * The donut SVG is rendered as a `data:` URI image, so it cannot inherit
 * `currentColor` from the tooltip. We pick a contrasting color based on the
 * active color theme kind so the percentage stays legible on both light and
 * dark backgrounds.
 */
function quotaChartTextColor(): string {
  const kind = vscode.window.activeColorTheme.kind;
  // Light covers Light + HighContrastLight (when available); everything else
  // (Dark, HighContrast/HighContrastDark) is treated as dark.
  const isLight = kind === vscode.ColorThemeKind.Light;
  return isLight ? "#1e1e1e" : "#e8e8e8";
}

function resetQuotaStatusBar(): void {
  if (!quotaStatusBarItem) {
    return;
  }

  if (!shouldShowQuotaStatusBar()) {
    quotaStatusBarItem.hide();
    return;
  }

  const text = formatQuotaStatusBarText(lastQuotaSnapshot, quotaViewMode);
  if (!text) {
    quotaStatusBarItem.text = "$(graph) Z.AI quota";
    quotaStatusBarItem.tooltip = new vscode.MarkdownString(
      "Z.AI quota not available. Click to refresh.\n\nIf you have not set an API key yet, add Z.AI in Language Models ('+ Add Models…').",
      true,
    );
    quotaStatusBarItem.tooltip.supportHtml = true;
    quotaStatusBarItem.tooltip.isTrusted = true;
    quotaStatusBarItem.backgroundColor = undefined;
    quotaStatusBarItem.show();
    return;
  }

  quotaStatusBarItem.text = text;
  const tooltip = new vscode.MarkdownString(
    formatQuotaTooltip(lastQuotaSnapshot, { textColor: quotaChartTextColor() }),
    true,
  );
  tooltip.supportHtml = true;
  tooltip.isTrusted = true;
  quotaStatusBarItem.tooltip = tooltip;
  quotaStatusBarItem.show();
}

function updateQuotaStatusBar(snapshot: QuotaSnapshot): void {
  lastQuotaSnapshot = snapshot;

  if (!quotaStatusBarItem) {
    return;
  }

  if (!shouldShowQuotaStatusBar()) {
    quotaStatusBarItem.hide();
    return;
  }

  const text = formatQuotaStatusBarText(snapshot, quotaViewMode);
  if (!text) {
    resetQuotaStatusBar();
    return;
  }

  quotaStatusBarItem.text = text;
  const tooltip = new vscode.MarkdownString(
    formatQuotaTooltip(snapshot, { textColor: quotaChartTextColor() }),
    true,
  );
  tooltip.supportHtml = true;
  tooltip.isTrusted = true;
  quotaStatusBarItem.tooltip = tooltip;

  // Color warnings based on the active view's percentage
  const window = quotaViewMode === "hourly"
    ? snapshot.tokenQuotas.find((q) => q.unit === "hour")
    : snapshot.tokenQuotas.find((q) => q.unit === "week");
  const pct = window?.percentage ?? 0;
  if (pct >= 95) {
    quotaStatusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  } else if (pct >= 80) {
    quotaStatusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  } else {
    quotaStatusBarItem.backgroundColor = undefined;
  }

  quotaStatusBarItem.show();
}

export function getLastQuotaSnapshot(): QuotaSnapshot | undefined {
  return lastQuotaSnapshot;
}

let hookDiagnosticChannel: vscode.OutputChannel | undefined;

function getHookDiagnosticChannel(): vscode.OutputChannel {
  if (!hookDiagnosticChannel) {
    hookDiagnosticChannel = vscode.window.createOutputChannel("Z.AI");
  }
  return hookDiagnosticChannel;
}

function hookDiagnostic(message: string): void {
  getHookDiagnosticChannel().appendLine(
    `[${new Date().toISOString()}] [contextWindowHook] ${message}`,
  );
}

async function syncExperimentalContextIndicator(): Promise<void> {
  if (isExperimentalContextIndicatorEnabled()) {
    const ok = await initializeContextWindowHookBridge(hookDiagnostic);
    if (!ok) {
      hookDiagnostic(
        "experimentalContextIndicator is enabled but the bridge could not activate. " +
        "The Copilot Chat footer will show default (estimated) usage. " +
        "This is expected if VS Code internals changed — check for extension updates.",
      );
    }
    return;
  }

  await disposeContextWindowHookBridge();
}

interface TransportRequestSummary {
  modelId: string;
  status?: number;
  durationMs: number;
  totalBytes: number;
  totalEvents: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  finishReason?: string;
  abortedReason?: string;
  errorMessage?: string;
}

class ZaiProvider implements vscode.LanguageModelChatProvider<ZaiModel> {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;
  private readonly apiKeysByModelId = new Map<string, string>();
  private readonly reasoningContentByToolCallId = new Map<string, string>();
  /** Tracks whether a BYOK group (from VS Code's Manage Language Models) has been observed. */
  private hasByokGroupConfigured = false;
  /** Last BYOK-sourced key observed in this session (used as a request fallback). */
  private byokApiKey: string | undefined;
  /** Fingerprint bookkeeping that decides when a BYOK key may replace the stored key. */
  private byokAdoptionState: ByokAdoptionState = initialByokAdoptionState();
  private byokAdoptionStateLoaded = false;
  private outputChannel: vscode.OutputChannel | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext
  ) {}

  private getOutputChannel(): vscode.OutputChannel {
    if (!this.outputChannel) {
      this.outputChannel = vscode.window.createOutputChannel("Z.AI");
      this.context.subscriptions.push(this.outputChannel);
    }
    return this.outputChannel;
  }

  private log(message: string): void {
    this.getOutputChannel().appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  /** Verbose diagnostics — only emitted when `zai.verboseLogs` is on. */
  private logVerbose(message: string): void {
    if (getSettings().verboseLogs) {
      this.log(message);
    }
  }

  private clearCachedApiKeys(): string[] {
    const keys = new Set<string>();
    for (const apiKey of this.apiKeysByModelId.values()) {
      keys.add(apiKey);
    }
    this.apiKeysByModelId.clear();
    return Array.from(keys);
  }

  private maskApiKey(apiKey: string): string {
    const trimmed = apiKey.trim();
    if (trimmed.length <= 8) {
      return trimmed.replace(/.(?=.{4})/g, "*");
    }
    const keep = 4;
    return `${trimmed.slice(0, keep)}…${trimmed.slice(-keep)}`;
  }

  /** Record that VS Code's BYOK configuration has provided a key. */
  private async markByokGroupConfigured(): Promise<void> {
    this.hasByokGroupConfigured = true;
  }

  // ---------------------------------------------------------------------------
  // API key storage policy (see src/apiKeyPolicy.ts for the incident write-up)
  // ---------------------------------------------------------------------------

  private async loadByokAdoptionState(): Promise<ByokAdoptionState> {
    if (!this.byokAdoptionStateLoaded) {
      this.byokAdoptionState = coerceByokAdoptionState(
        this.context.globalState.get<unknown>(BYOK_ADOPTION_STATE_KEY),
      );
      this.byokAdoptionStateLoaded = true;
    }
    return this.byokAdoptionState;
  }

  private async persistByokAdoptionState(next: ByokAdoptionState): Promise<void> {
    this.byokAdoptionState = next;
    this.byokAdoptionStateLoaded = true;
    await this.context.globalState.update(BYOK_ADOPTION_STATE_KEY, next);
  }

  /**
   * Store a key in SecretStorage and record where it came from.
   *
   * Refuses values that cannot be a Z.AI key — most importantly the
   * `${input:chat.lm.secret.*}` placeholders VS Code can hand back when a
   * group's secret is unresolvable. Persisting one of those is what turned a
   * single bad read into "every request returns 401" in 0.6.3.
   */
  private async storeApiKey(
    value: string,
    source: Exclude<ApiKeySource, "none">,
    byokFingerprint?: string,
  ): Promise<boolean> {
    const shape = describeApiKey(value);
    if (!shape.plausible) {
      this.log(
        `Refusing to store an unusable API key — ${describeApiKeyProblem(shape) ?? "value rejected by policy"} (${formatApiKeyShape(shape, "candidate")}, source=${source}).`,
      );
      return false;
    }

    await this.context.secrets.store(SECRET_KEY, value.trim());
    const state = await this.loadByokAdoptionState();
    await this.persistByokAdoptionState(
      source === "byok"
        ? decideByokAdoption(state, shape.fingerprint).state
        : markExtensionWrite(state, shape.fingerprint, byokFingerprint),
    );
    this.log(`Stored API key (${formatApiKeyShape(shape, `source=${source}`)}).`);
    return true;
  }

  /**
   * Resolve the key for a chat request.
   *
   * Priority: SecretStorage (the single store this extension can write
   * reliably, kept fresh by {@link storeApiKey}) → the BYOK key observed in
   * this session → the key captured when the model was last advertised.
   * The shape is validated so a poisoned value fails with an explanation
   * instead of an opaque 401 from Z.AI.
   */
  private async resolveRequestApiKey(modelId: string): Promise<{
    apiKey: string | undefined;
    source: ApiKeySource;
    shape: ApiKeyShape;
  }> {
    const stored = await this.context.secrets.get(SECRET_KEY);
    const candidates: Array<{ value: string | undefined; source: ApiKeySource }> = [
      { value: stored, source: "extension" },
      { value: this.byokApiKey, source: "byok" },
      { value: this.apiKeysByModelId.get(modelId), source: "extension" },
    ];

    for (const candidate of candidates) {
      const shape = describeApiKey(candidate.value);
      if (shape.plausible && candidate.value) {
        if (candidate.source !== "extension" || candidate.value !== stored) {
          this.log(`Using API key from ${candidate.source} (${formatApiKeyShape(shape)}).`);
        }
        return { apiKey: candidate.value.trim(), source: candidate.source, shape };
      }
    }

    const storedShape = describeApiKey(stored);
    return { apiKey: undefined, source: "none", shape: storedShape };
  }

  private async clearConfiguredProviderApiKey(): Promise<string[]> {
    const configuration = vscode.workspace.getConfiguration("zai");
    const inspect = configuration.inspect<string>("apiKey");
    if (!inspect) {
      return [];
    }

    const keys = collectConfiguredApiKeysFromInspect(inspect);
    if (keys.length === 0) {
      return [];
    }

    // Map the numeric target codes produced by `planApiKeyClear` back to the
    // real `vscode.ConfigurationTarget` enum values.
    const targetByCode: Record<number, vscode.ConfigurationTarget> = {
      1: vscode.ConfigurationTarget.Global,
      2: vscode.ConfigurationTarget.Workspace,
      3: vscode.ConfigurationTarget.WorkspaceFolder,
    };

    for (const step of planApiKeyClear(inspect)) {
      const target = targetByCode[step.target];
      if (target === undefined) {
        this.log(`Skipping unknown configuration target code ${step.target}`);
        continue;
      }

      // Language-scoped overrides require a language-scoped configuration
      // and `overrideInLanguage: true`; flat targets use the base config.
      const config = step.languageId
        ? vscode.workspace.getConfiguration("zai", { languageId: step.languageId })
        : configuration;

      try {
        await config.update("apiKey", undefined, target, step.languageId ? true : undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const scope = step.languageId ? ` (language "${step.languageId}")` : "";
        this.log(`Failed to clear zai.apiKey for target ${target}${scope}: ${message}`);
      }
    }

    return Array.from(keys);
  }

  async manage(): Promise<void> {
    const apiKey = await this.context.secrets.get(SECRET_KEY);
    const cachedApiKeys = Array.from(this.apiKeysByModelId.values());
    const configuration = vscode.workspace.getConfiguration("zai");
    const configuredApiKeys = collectConfiguredApiKeysFromInspect(configuration.inspect<string>("apiKey"));

    // Reuse the already-loaded `apiKey` instead of re-reading SecretStorage,
    // and short-circuit on the boolean helper so we don't materialize the
    // full key list just to decide whether to show the manage menu.
    const hasExistingKeys = hasAnyKnownApiKey({ secretApiKey: apiKey, cachedApiKeys, configuredApiKeys });

    if (!hasExistingKeys) {
      // No key anywhere. Offer the extension-managed entry point first: it
      // always works, whereas VS Code's own group actions silently no-op when
      // the stored apiKey is a `${input:chat.lm.secret.*}` placeholder.
      await this.promptAndStoreApiKey();
      return;
    }

    const choice = await vscode.window.showQuickPick(
      [
        { label: "$(key) Set / Update API Key (stored by this extension)", action: "setKey" as const },
        { label: "$(gear) Open Language Models (BYOK)…", action: "configure" as const },
        { label: "$(info) Show stored key info (length, shape, fingerprint)", action: "info" as const },
        { label: "$(trash) Forget stored API key", action: "forget" as const },
        { label: "$(trash) Clear Legacy API Key (SecretStorage)", action: "clear" as const },
        { label: "$(plug) Test Connection", action: "test" as const },
        { label: "$(refresh) Refresh Models", action: "refresh" as const },
        { label: "$(graph) Show Quota", action: "quota" as const }
      ],
      {
        title: "Manage Z.AI",
        placeHolder: describeApiKey(apiKey).present
          ? `Stored key: ${formatApiKeyShape(describeApiKey(apiKey))}`
          : "Choose an action"
      }
    );

    if (!choice) {
      return;
    }

    if (choice.action === "info") {
      await this.showStoredKeyInfo();
      return;
    }

    if (choice.action === "forget") {
      await this.forgetStoredApiKey();
      return;
    }

    if (choice.action === "setKey") {
      await this.promptAndStoreApiKey();
      return;
    }

    if (choice.action === "configure") {
      await this.openByokFlow();
      return;
    }

    if (choice.action === "clear") {
      const allKeys = new Set<string>();

      if (apiKey) {
        allKeys.add(apiKey);
      }
      for (const cachedKey of this.clearCachedApiKeys()) {
        allKeys.add(cachedKey);
      }

      const configuredKeys = await this.clearConfiguredProviderApiKey();
      configuredKeys.forEach((key) => allKeys.add(key));

      await this.context.secrets.delete(SECRET_KEY);
      this.hasByokGroupConfigured = false;
      this.byokApiKey = undefined;
      await this.persistByokAdoptionState(markKeyForgotten(await this.loadByokAdoptionState()));
      this.changeEmitter.fire();

      const cleared = Array.from(allKeys).map((key) => this.maskApiKey(key));
      this.log(`Cleared Z.AI API key(s): ${cleared.join(", ")}`);
      vscode.window.showInformationMessage(
        cleared.length > 0 ? "Z.AI API key cleared." : "Z.AI API key cleanup performed.",
      );
      return;
    }

    if (choice.action === "test") {
      await this.testConnection();
      return;
    }

    if (choice.action === "quota") {
      await this.showQuota();
      return;
    }

    this.changeEmitter.fire();
    vscode.window.showInformationMessage("Z.AI models refreshed.");
  }

  async testConnection(): Promise<void> {
    const resolved = await this.resolveRequestApiKey("");
    const apiKey = resolved.apiKey;
    const shape = resolved.shape;
    if (!apiKey) {
      vscode.window.showErrorMessage(
        `Z.AI: no usable API key — ${describeApiKeyProblem(shape) ?? "nothing is stored"}. ` +
          `Run 'Z.AI: Set / Update API Key' (or add the provider via Language Models, "+ Add Models…" → Z.AI).`,
      );
      return;
    }

    const statusBar = vscode.window.setStatusBarMessage(`$(loading~spin) Testing Z.AI connection...`);
    this.log(
      `Testing connection to ${CHAT_COMPLETIONS_URL} using ${formatApiKeyShape(shape, `key from ${resolved.source}`)}`,
    );

    try {
      const response = await fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "glm-4.7",
          messages: [{ role: "user", content: "reply with just: ok" }],
          max_tokens: 10,
          stream: false
        })
      });

      const responseText = await response.text();
      statusBar.dispose();
      this.logVerbose(`Test response (${response.status}): ${responseText}`);
      this.getOutputChannel().show(true);

      if (response.ok) {
        vscode.window.showInformationMessage(`Z.AI: Connection OK (HTTP ${response.status}). Check Output panel for details.`);
      } else {
        vscode.window.showErrorMessage(`Z.AI: Connection failed (HTTP ${response.status}). Check Output panel for details.`);
      }
    } catch (error) {
      statusBar.dispose();
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Test connection error: ${message}`);
      this.getOutputChannel().show(true);
      vscode.window.showErrorMessage(`Z.AI: Connection error - ${message}`);
    }
  }

  /**
   * Deprecated key-entry point, kept so the `zai.setApiKey` command id still
   * resolves. Prefer {@link promptAndStoreApiKey} (extension-managed) or the
   * native BYOK flow ({@link openByokFlow}).
   */
  async setApiKey(): Promise<void> {
    await this.promptAndStoreApiKey();
  }

  /**
   * Prompt for an API key and store it in SecretStorage, then refresh models.
   *
   * WHY THIS EXISTS: this extension's own prompt is the only key-entry path it
   * fully controls. VS Code's "Update API Key" for a provider group works, but
   * what it resolves to is opaque to us — and 0.6.3 proved that blindly
   * persisting whatever VS Code hands over (see {@link storeApiKey}) can break
   * every request at once.
   *
   * The value is validated before it is stored: a placeholder or a truncated
   * paste is reported instead of silently becoming the key used by all
   * requests.
   */
  async promptAndStoreApiKey(): Promise<void> {
    const existing = await this.context.secrets.get(SECRET_KEY);
    const existingShape = describeApiKey(existing);
    const apiKey = await vscode.window.showInputBox({
      title: "Z.AI API Key",
      prompt: existingShape.present
        ? `Enter a new Z.AI API key to replace the stored one (currently ${formatApiKeyShape(existingShape)}).`
        : "Paste your Z.AI API key. It is stored in VS Code SecretStorage and only sent to Z.AI.",
      password: true,
      ignoreFocusOut: true,
      placeHolder: existingShape.present
        ? "•••••••• (a key is already stored)"
        : "id.secret (Z.AI keys look like <id>.<secret>)",
      validateInput: (value) => {
        if (!value?.trim()) {
          return undefined;
        }
        const shape = describeApiKey(value);
        if (shape.looksLikePlaceholder) {
          return "That looks like a VS Code secret placeholder, not an API key.";
        }
        if (shape.hasInnerWhitespace) {
          return "The key contains whitespace — paste it without line breaks.";
        }
        if (shape.length < 16) {
          return `That is only ${shape.length} characters — likely a partial paste.`;
        }
        return undefined;
      },
    });

    if (!apiKey || !apiKey.trim()) {
      return;
    }

    const shape = describeApiKey(apiKey);
    const problem = describeApiKeyProblem(shape);
    if (problem && !shape.matchesZaiShape) {
      const choice = await vscode.window.showWarningMessage(
        `Z.AI: this key looks unusual — ${problem}. Stored as ${formatApiKeyShape(shape)}.`,
        { modal: true },
        "Save anyway",
      );
      if (choice !== "Save anyway") {
        return;
      }
    }

    const stored = await this.storeApiKey(apiKey, "extension", fingerprintApiKey(this.byokApiKey));
    if (!stored) {
      void vscode.window.showErrorMessage(
        `Z.AI: could not store that key — ${describeApiKeyProblem(shape) ?? "it was rejected by the key policy"}.`,
      );
      return;
    }

    // A key entered here is authoritative: drop the BYOK-group suppression flag
    // so a fresh groupless call is served, and let the adoption policy keep a
    // stale BYOK group value from overwriting it later.
    this.hasByokGroupConfigured = false;
    this.changeEmitter.fire();
    vscode.window.showInformationMessage(
      `${existingShape.present ? "Z.AI API key updated." : "Z.AI API key saved."} (${formatApiKeyShape(shape)})`,
    );
  }

  /**
   * Show what the extension is actually sending, without revealing the key.
   *
   * Added after the 2026-09-14 incident, where a 49-character key was silently
   * replaced by a 32-character value and the only symptom was a 401 from every
   * endpoint. Length + shape + fingerprint are enough to spot that in one look.
   */
  async showStoredKeyInfo(): Promise<void> {
    const stored = await this.context.secrets.get(SECRET_KEY);
    const shape = describeApiKey(stored);
    const state = await this.loadByokAdoptionState();
    const byokShape = describeApiKey(this.byokApiKey);
    const problem = describeApiKeyProblem(shape);

    const lines = [
      "# Z.AI stored API key",
      "",
      `- Stored key: ${formatApiKeyShape(shape, "SecretStorage")}`,
      `- Matches Z.AI's \`id.secret\` shape: ${shape.matchesZaiShape ? "yes" : "no"}`,
      `- Assessment: ${shape.present ? (problem ?? "looks usable") : "no key stored"}`,
      `- Applied source: ${state.appliedSource}`,
      `- Last BYOK value observed this session: ${this.byokApiKey ? formatApiKeyShape(byokShape) : "(none)"}`,
      "",
      "A fingerprint is a one-way hash prefix: it identifies a key without exposing it.",
    ];
    const doc = await vscode.workspace.openTextDocument({
      content: lines.join("\n"),
      language: "markdown",
    });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    this.log(`Stored key info: ${formatApiKeyShape(shape)} assessment=${problem ?? "ok"}`);
  }

  /** Remove the stored key and forget the adoption bookkeeping. */
  async forgetStoredApiKey(): Promise<void> {
    const existing = await this.context.secrets.get(SECRET_KEY);
    if (!existing) {
      void vscode.window.showInformationMessage("Z.AI: no stored API key to forget.");
      return;
    }

    const choice = await vscode.window.showWarningMessage(
      `Z.AI: delete the stored API key (${formatApiKeyShape(describeApiKey(existing))})?`,
      { modal: true },
      "Delete key",
    );
    if (choice !== "Delete key") {
      return;
    }

    await this.context.secrets.delete(SECRET_KEY);
    this.clearCachedApiKeys();
    this.byokApiKey = undefined;
    await this.persistByokAdoptionState(markKeyForgotten(await this.loadByokAdoptionState()));
    this.changeEmitter.fire();
    void vscode.window.showInformationMessage(
      "Z.AI: stored API key removed. Run 'Z.AI: Set / Update API Key' to add the current key.",
    );
  }

  /**
   * Open VS Code's native Language Models (BYOK) flow so the user adds or
   * updates the Z.AI key through VS Code itself.
   *
   * WHY THIS IS THE ONLY SUPPORTED PATH: VS Code builds a group's gear-menu
   * actions only when that group carries a stored `configuration` (an entry in
   * `chatLanguageModels.json`). A key that lives only in our SecretStorage
   * produces a groupless/default model set — VS Code shows those models, but
   * their gear menu is empty, so clicking the gear icon does nothing and there
   * is no "Delete Group". Adding Z.AI via "+ Add Models…" writes the `zai`
   * entry VS Code needs to offer Update API Key / Delete Group.
   */
  async openByokFlow(): Promise<void> {
    this.log("Opening VS Code Language Models (BYOK) flow for Z.AI.");
    try {
      await vscode.commands.executeCommand("workbench.action.chat.manage");
      void vscode.window.showInformationMessage(
        'Z.AI: in Language Models, click "+ Add Models…" → Z.AI and paste your API key. ' +
          "That creates the group VS Code needs for Update API Key and Delete Group.",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Could not open the Language Models panel: ${message}`);
      void vscode.window.showWarningMessage(
        'Z.AI: open "Chat: Manage Language Models" manually, then choose "+ Add Models…" → Z.AI.',
      );
    }
  }

  async showDiagnostics(): Promise<void> {
    const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
    const lines = models.map((model) => {
      const limits = modelLimits(model.id);
      return [
      `- ${model.id}`,
      `  name: ${model.name}`,
      `  family: ${model.family}`,
      `  vendor: ${model.vendor}`,
      `  version: ${model.version}`,
      `  maxInputTokens: ${model.maxInputTokens}`,
      `  advertisedMaxOutputTokens: ${limits.advertisedMaxOutputTokens}`,
      `  advertisedContextWindow: ${limits.advertisedContextWindow}`,
      `  apiMaxOutputTokens: ${limits.maxOutputTokens}`,
      ...(MODEL_LIMITS[model.id] ? [] : ["  limits: using default fallback"])
      ].join("\n");
    });

    const content = [
      "# Z.AI Diagnostics",
      "",
      `Models visible through vscode.lm.selectChatModels({ vendor: "zai" }): ${models.length}`,
      "",
      ...lines
    ].join("\n");

    const doc = await vscode.workspace.openTextDocument({ content, language: "markdown" });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  }

  async showQuota(): Promise<void> {
    const snapshot = lastQuotaSnapshot;
    const apiKey = await this.context.secrets.get(SECRET_KEY);

    // Try to refresh quota proactively if we have a key but no snapshot yet.
    if (apiKey && (!snapshot || !hasQuotaSnapshot(snapshot))) {
      const statusBar = vscode.window.setStatusBarMessage(`$(loading~spin) Refreshing Z.AI quota...`);
      try {
        await this.refreshQuota(apiKey);
      } finally {
        statusBar.dispose();
      }
    }

    if (!apiKey) {
      const choice = await vscode.window.showWarningMessage(
        "Z.AI: No API key set. Configure an API key to view Coding Plan quota.",
        "Open Language Models",
      );
      if (choice === "Open Language Models") {
        await this.openByokFlow();
      }
      return;
    }

    const current = lastQuotaSnapshot;
    if (!current || !hasQuotaSnapshot(current)) {
      vscode.window.showInformationMessage(
        "Z.AI: Could not retrieve Coding Plan quota. " +
        "Check the Z.AI management dashboard (z.ai/manage/quota) for authoritative numbers.",
      );
      return;
    }

    const plan = current.planLevel
      ? ` (${current.planLevel.charAt(0).toUpperCase()}${current.planLevel.slice(1).toLowerCase()} plan)`
      : "";
    const lines: string[] = [`# Z.AI Coding Plan quota${plan}`, ""];

    for (const q of current.tokenQuotas) {
      lines.push(`## ${q.windowName}`);
      lines.push(`- Usage: ${Math.round(q.percentage)}%`);
      const reset = resetCountdown(q.nextResetTime, current.capturedAt);
      if (reset) lines.push(`- Resets in: ${reset}`);
      lines.push("");
    }

    if (current.timeLimits.length > 0) {
      lines.push("## MCP tool limits");
      for (const tl of current.timeLimits) {
        lines.push(`- ${tl.windowName}: ${Math.round(tl.percentage)}%`);
      }
      lines.push("");
    }

    lines.push(`_Captured: ${new Date(current.capturedAt).toISOString()}_`);

    const doc = await vscode.workspace.openTextDocument({
      content: lines.join("\n"),
      language: "markdown",
    });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  }

  /** Refresh quota using API key from SecretStorage. */
  async refreshQuotaFromSecret(): Promise<QuotaSnapshot | undefined> {
    const apiKey = await this.context.secrets.get(SECRET_KEY);
    if (!apiKey) {
      return undefined;
    }
    return this.refreshQuota(apiKey);
  }

  /**
   * Fetches the current Coding Plan quota from the Z.AI monitor endpoint.
   */
  async refreshQuota(apiKey: string): Promise<QuotaSnapshot | undefined> {
    try {
      const snapshot = await fetchQuotaSnapshot({ apiKey });
      updateQuotaStatusBar(snapshot);
      this.log(`Refreshed quota: ${formatQuotaLogLine(snapshot) ?? "(no fields)"}`);
      return snapshot;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Quota refresh failed: ${message}`);
      return undefined;
    }
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken
  ): Promise<ZaiModel[]> {
    const opts = options as { configuration?: { apiKey?: string } };

    // 1. Try BYOK configuration first (VS Code may supply the API key directly).
    const rawByokKey =
      typeof opts?.configuration?.apiKey === "string" ? opts.configuration.apiKey.trim() : undefined;
    const byokShape = describeApiKey(rawByokKey);
    let apiKey = byokShape.plausible ? rawByokKey : undefined;

    if (rawByokKey && !byokShape.plausible) {
      // VS Code handed over something that is not a usable key (typically an
      // unresolved `${input:chat.lm.secret.*}` placeholder for a group whose
      // secret this extension cannot read). Never let it reach the key store.
      this.log(
        `Ignoring unusable BYOK value from VS Code (${formatApiKeyShape(byokShape)}) — ${describeApiKeyProblem(byokShape) ?? "rejected by key policy"}.`,
      );
    }

    // A call that carries a usable BYOK key is a configured-group call. Record
    // that the vendor is configured natively, so the groupless call stays
    // silent (issue #106 — without this, models appear twice).
    if (apiKey) {
      this.byokApiKey = apiKey;
      await this.markByokGroupConfigured();
    } else if (opts?.configuration !== undefined && !rawByokKey) {
      // A group call with a non-undefined configuration that carries no API
      // key is a per-model configuration group (only `settings`, no key —
      // e.g. a `reasoningEffort` picked in the model picker). VS Code
      // resolves its configuration to `{}` here. The groupless call already
      // served the models via SecretStorage, so serving them again would
      // duplicate every model. The per-model settings still apply at request
      // time via `modelConfiguration`.
      return [];
    }

    // 2. Fall back to the extension's own secret storage when BYOK did not
    //    provide a usable key.
    if (!apiKey) {
      if (this.hasByokGroupConfigured) {
        return [];
      }
      apiKey = await this.context.secrets.get(SECRET_KEY);
      const storedShape = describeApiKey(apiKey);
      if (storedShape.plausible) {
        apiKey = apiKey?.trim();
      } else {
        const storedProblem = describeApiKeyProblem(storedShape);
        this.log(
          `provideLanguageModelChatInformation: stored key is unusable (${formatApiKeyShape(storedShape)}) — ${storedProblem ?? "rejected by key policy"}. Run 'Z.AI: Set / Update API Key'.`,
        );
        apiKey = undefined;
      }
    }

    // 3. Adopt a BYOK key into SecretStorage only when it is new information
    //    (first time seen, or changed since last seen). Writing it on every
    //    model refresh let a stale group key silently replace a key the user
    //    had just entered — the 0.6.3 regression behind the 2026-09-14 401s.
    if (apiKey) {
      const shape = describeApiKey(apiKey);
      const existing = await this.context.secrets.get(SECRET_KEY);
      if (existing?.trim() === apiKey) {
        // Already the stored value — nothing to do.
      } else if (byokShape.plausible) {
        const state = await this.loadByokAdoptionState();
        const decision = decideByokAdoption(state, shape.fingerprint);
        if (decision.adopt) {
          await this.persistByokAdoptionState(decision.state);
          await this.context.secrets.store(SECRET_KEY, apiKey);
          this.log(
            `Adopted VS Code BYOK key into SecretStorage (${decision.reason}, ${formatApiKeyShape(shape)}).`,
          );
        } else {
          this.log(
            `Keeping the existing stored key; BYOK value not adopted (${decision.reason}, ${formatApiKeyShape(shape)}).`,
          );
        }
      } else if (!describeApiKey(existing).plausible) {
        // A key sourced from the extension's own store, with nothing usable
        // stored yet: seed SecretStorage so the value survives a restart.
        await this.storeApiKey(apiKey, "extension", fingerprintApiKey(this.byokApiKey));
      }
    }

    if (!apiKey) {
      this.log(
        "provideLanguageModelChatInformation: no API key — returning [] (Z.AI will NOT appear in the picker). Add Z.AI via Language Models ('+ Add Models…').",
      );
      return [];
    }

    if (token.isCancellationRequested) {
    this.logVerbose("provideLanguageModelChatInformation: cancelled before fetch.");
      return [];
    }

    const models = await this.fetchModels(apiKey);
    this.logVerbose(
      `provideLanguageModelChatInformation: advertising ${models.length} model(s) to VS Code [${models.slice(0, 3).join(", ")}${models.length > 3 ? ", …" : ""}]`,
    );
    const settings = getSettings();

    return models.map((modelId) => {
      const limits = modelLimits(modelId, settings);
      this.apiKeysByModelId.set(modelId, apiKey);

      return {
        id: modelId,
        name: `Z.AI / ${formatModelName(modelId)}`,
        // A stable real family name ("glm") so VS Code's family-based model
        // selection/grouping works — a per-model unique string previously
        // broke `modelFamily` routing and sticky grouping.
        family: "glm",
        version: "1.0.0",
        detail: `Z.AI · ${describeReasoning(modelId, settings.reasoningEffort)}`,
        tooltip: `Z.AI model: ${modelId}`,
        // VS Code 1.126 chatModelPicker.ts expects category as string (or omitted).
        // Sending an object { label, order } crashes the model picker popup
        // with "a.charAt is not a function" during sort/compare.
        category: "Z.AI",
        isUserSelectable: true,
        maxInputTokens: limits.advertisedMaxInputTokens,
        maxOutputTokens: limits.advertisedMaxOutputTokens,
        capabilities: modelCapabilities(modelId),
        // Per-model "Thinking Effort" chips in the model picker details popup.
        // VS Code persists the user's pick per model and replays it on every
        // request via `options.modelConfiguration` (read in
        // provideLanguageModelChatResponse). Silently ignored by older VS Code
        // builds that don't render configurationSchema.
        ...(effortSchemaProperty(modelId)
          ? {
              configurationSchema: {
                type: "object",
                properties: { reasoningEffort: effortSchemaProperty(modelId)! }
              }
            }
          : {}),
        endpointKind: "chat-completions"
      };
    });
  }

  async provideLanguageModelChatResponse(
    model: ZaiModel,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken
  ): Promise<void> {
    // Resolve the key through the storage policy: SecretStorage first (the
    // only store this extension writes), then a BYOK key observed in this
    // session, then the key captured when the model was advertised. Values are
    // shape-validated so a poisoned store fails with an explanation instead of
    // an opaque 401 from Z.AI.
    const resolved = await this.resolveRequestApiKey(model.id);
    const apiKey = resolved.apiKey;

    if (!apiKey) {
      const problem = describeApiKeyProblem(resolved.shape);
      throw new Error(
        `Z.AI API key is required${problem ? ` — ${problem}` : ""}. ` +
          `Run 'Z.AI: Set / Update API Key' (or add Z.AI via Language Models, '+ Add Models…'), then retry.`,
      );
    }

    // Vision bridge pre-pass (modlens): convert image DataParts to structured
    // text evidence BEFORE convertMessage() strips them. Native vision models
    // (glm-5.3-flash, -v models) skip the bridge — their image_url parts are
    // forwarded as-is by convertMessage(includeImages=true). Never breaks the
    // request on failure.
    const nativeVision = isNativeVisionModel(model.id);
    let effectiveMessages: readonly vscode.LanguageModelChatRequestMessage[] = messages;
    if (!nativeVision && isVisionBridgeEnabled()) {
      const bridge = getVisionBridge(this.context);
      effectiveMessages = await bridge.processMessages(messages, token, progress);
    }

    const buildApiMessages = (includeImages: boolean) =>
      normalizeMessages(
        effectiveMessages.flatMap((message) =>
          convertMessage(message, this.reasoningContentByToolCallId, includeImages),
        ),
      );
    let apiMessages = buildApiMessages(nativeVision);
    const sentNativeImages = nativeVision && apiMessages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
    const baseSettings = getSettings();
    // Per-model "Thinking Effort" picked in the model picker (see
    // configurationSchema in provideLanguageModelChatInformation) overrides the
    // global `zai.reasoningEffort` setting for this request. Older VS Code
    // builds shipped the field under `configuration` — only accept that shape
    // when it actually carries a reasoningEffort key (never mistake an auth
    // configuration object for model settings).
    const modelConfiguration =
      (options as { modelConfiguration?: Record<string, unknown> }).modelConfiguration;
    const legacyConfiguration =
      (options as { configuration?: Record<string, unknown> }).configuration;
    const perModelEffort =
      modelConfiguration?.reasoningEffort ?? legacyConfiguration?.reasoningEffort;
    const settings = isReasoningEffort(perModelEffort)
      ? { ...baseSettings, reasoningEffort: perModelEffort }
      : baseSettings;
    if (isReasoningEffort(perModelEffort)) {
      this.log(`Reasoning: per-model effort '${perModelEffort}' (model picker) overrides setting '${baseSettings.reasoningEffort}'.`);
    }
    const limits = modelLimits(model.id, settings);
    const localRequestId = crypto.randomUUID();

    this.logVerbose(`Request: model=${model.id} messages=${apiMessages.length}${sentNativeImages ? " images=inline(image_url)" : ""}`);
    if (settings.debugReasoning) {
      this.log("Reasoning debug is enabled. Provider reasoning_content will be written to this output channel when available.");
    }

    const outputChannel = this.getOutputChannel();

    // Estimate the output buffer for context window tracking (includes the
    // request-level tools schemas, which count against the prompt server-side)
    const estimatedInputTokens = estimateTotalTokens(apiMessages) + estimateToolsTokens(options.tools);
    const maxAvailableOutput = Math.max(1024, limits.contextWindow - estimatedInputTokens);
    const contextWindowOutputBuffer = Math.min(limits.maxOutputTokens, maxAvailableOutput);

    try {
      await streamChatCompletions(
        CHAT_COMPLETIONS_URL,
        apiKey,
        model.id,
        apiMessages,
        options,
        settings,
        limits,
        progress,
        token,
        outputChannel,
        (toolCallIds, reasoningContent) => {
          for (const toolCallId of toolCallIds) {
            this.reasoningContentByToolCallId.set(toolCallId, reasoningContent);
          }
        },
        localRequestId,
        contextWindowOutputBuffer,
        (summary) => {
          updateUsageStatusBar("Z.AI", model.id, summary);
          const usageLog = formatUsageLogLine({
            promptTokens: summary.promptTokens,
            completionTokens: summary.completionTokens,
            totalTokens: summary.totalTokens,
            cachedTokens: summary.cachedTokens,
            finishReason: summary.finishReason,
          });
          if (usageLog && getSettings().verboseLogs) {
            outputChannel.appendLine(`[usage] ${usageLog}`);
          }
        },
      );
      this.logVerbose(`Request completed: model=${model.id}`);
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);

      // Safety net for native vision pass-through: if the coding endpoint
      // rejects image_url for this model (shape may change per release),
      // retry ONCE with images stripped so the turn still gets a text answer
      // instead of a hard failure. The notice tells the user what happened.
      if (
        sentNativeImages &&
        /content\.type is invalid|allowed values.*['"]text['"]/i.test(message)
      ) {
        this.log(
          `Native image_url rejected by the endpoint for ${model.id} — retrying once with images stripped (vision bridge is the fallback for this model).`,
        );
        apiMessages = buildApiMessages(false);
        try {
          await streamChatCompletions(
            CHAT_COMPLETIONS_URL,
            apiKey,
            model.id,
            apiMessages,
            options,
            settings,
            limits,
            progress,
            token,
            outputChannel,
            (toolCallIds, reasoningContent) => {
              for (const toolCallId of toolCallIds) {
                this.reasoningContentByToolCallId.set(toolCallId, reasoningContent);
              }
            },
            localRequestId,
            contextWindowOutputBuffer,
            (summary) => {
              updateUsageStatusBar("Z.AI", model.id, summary);
              const usageLog = formatUsageLogLine({
                promptTokens: summary.promptTokens,
                completionTokens: summary.completionTokens,
                totalTokens: summary.totalTokens,
                cachedTokens: summary.cachedTokens,
                finishReason: summary.finishReason,
              });
              if (usageLog && getSettings().verboseLogs) {
                outputChannel.appendLine(`[usage] ${usageLog}`);
              }
            },
          );
          this.logVerbose(`Request completed (images stripped retry): model=${model.id}`);
          void vscode.window.showWarningMessage(
            `Z.AI: ${model.id} rejected inline images — the request was retried without them. Enable the vision bridge (Z.AI: Setup Vision Bridge) for image support on this model.`,
          );
          return;
        } catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
          message = retryMessage;
          this.log(`Images-stripped retry also failed: ${retryMessage}`);
          // fall through to the normal error reporting below with the retry error
          const isTimeoutRetry = retryMessage.includes("timed out") || retryMessage.includes("Timeout") || retryMessage.includes("inactive");
          const isFlagshipRetry = (MODEL_LIMITS[model.id]?.contextWindow ?? 0) >= 200000;
          const friendlyRetryMsg = isTimeoutRetry
            ? `Z.AI request to ${model.id} timed out. ${isFlagshipRetry ? `glm-5.3 / glm-5.2 / glm-5.1 / glm-5 / glm-4.7 are large-context flagship models (200K–1M) and need longer timeouts (default 3 min, inactivity 90-180s).` : ``} Try: (1) retry, (2) increase \`zai.requestTimeout\`, (3) clear chat history. Detail: ${retryMessage}`
            : `Z.AI request failed: ${retryMessage}`;
          this.log(`ERROR model=${model.id}: ${retryMessage}`);
          this.getOutputChannel().show(true);
          vscode.window.showErrorMessage(friendlyRetryMsg);
          throw retryError;
        }
      }

      // Z.AI error 1261 ("Prompt exceeds max length"): the server-side prompt
      // limit was exceeded (char-based local estimate under-counted, or the
      // conversation grew past the model's effective window). Retry ONCE with
      // historical reasoning_content stripped — the largest safely-removable
      // overhead — before surfacing an actionable error.
      if (/"1261"|exceeds max length/i.test(message)) {
        const hadReasoning = apiMessages.some((m) => typeof m.reasoning_content === "string" && m.reasoning_content.length > 0);
        if (hadReasoning) {
          this.log(`Z.AI error 1261 (prompt exceeds max length) — retrying once with historical reasoning_content stripped.`);
          const retryMessages = apiMessages.map((m) => {
            if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) {
              const { reasoning_content: _dropped, ...rest } = m;
              return rest as ApiMessage;
            }
            return m;
          });
          try {
            await streamChatCompletions(
              CHAT_COMPLETIONS_URL,
              apiKey,
              model.id,
              retryMessages,
              options,
              settings,
              limits,
              progress,
              token,
              outputChannel,
              (toolCallIds, reasoningContent) => {
                for (const toolCallId of toolCallIds) {
                  this.reasoningContentByToolCallId.set(toolCallId, reasoningContent);
                }
              },
              localRequestId,
              contextWindowOutputBuffer,
              (summary) => {
                updateUsageStatusBar("Z.AI", model.id, summary);
                const usageLog = formatUsageLogLine({
                  promptTokens: summary.promptTokens,
                  completionTokens: summary.completionTokens,
                  totalTokens: summary.totalTokens,
                  cachedTokens: summary.cachedTokens,
                  finishReason: summary.finishReason,
                });
                if (usageLog && getSettings().verboseLogs) {
                  outputChannel.appendLine(`[usage] ${usageLog}`);
                }
              },
            );
            this.logVerbose(`Request completed (1261 reasoning-stripped retry): model=${model.id}`);
            void vscode.window.showWarningMessage(
              `Z.AI: ${model.id} hit the prompt-length limit (1261). The request was retried without historical reasoning. Start a new chat or clear history to stay under the ${limits.contextWindow} token window.`,
            );
            return;
          } catch (retryError) {
            const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
            this.log(`1261 reasoning-stripped retry also failed: ${retryMessage}`);
            vscode.window.showErrorMessage(
              `Z.AI: prompt for ${model.id} exceeds the model's max length (error 1261) even after trimming reasoning history. Start a new chat, clear chat history, or lower \`zai.maxInputTokens\` (e.g. 96000) so VS Code compacts sooner.`,
            );
            throw retryError;
          }
        }
        vscode.window.showErrorMessage(
          `Z.AI: prompt for ${model.id} exceeds the model's max length (error 1261). Start a new chat, clear chat history, or lower \`zai.maxInputTokens\` (e.g. 96000) so VS Code compacts sooner.`,
        );
        throw error;
      }

      const isTimeout = message.includes("timed out") || message.includes("Timeout") || message.includes("inactive");
      const isOverload = /"1305"|temporarily overloaded/i.test(message);
      const isFlagship = (MODEL_LIMITS[model.id]?.contextWindow ?? 0) >= 200000;
      const friendlyMsg = isOverload
        ? `Z.AI servers are temporarily overloaded (error 1305) — ${model.id} requests were retried for ~90s without success. Try: (1) send again in a minute, (2) switch to another model (e.g. glm-5.3-flash / glm-4.5-flash), or (3) reduce request size. Detail: ${message}`
        : isTimeout
        ? `Z.AI request to ${model.id} timed out. ${isFlagship
            ? `glm-5.3 / glm-5.2 / glm-5.1 / glm-5 / glm-4.7 are large-context flagship models (200K–1M) and need longer timeouts (default 3 min, inactivity 90-180s). Note: glm-5.3 always thinks — lowering \`zai.reasoningEffort\` also reduces latency.`
            : ``
          } Try: (1) retry — Z.AI servers may be under load, (2) increase \`zai.requestTimeout\` in Settings (max 300000ms), (3) try a smaller/faster model like \`glm-4.5-flash\`, or (4) clear chat history to reduce context size. Detail: ${message}`
        : `Z.AI request failed: ${message}`;
      this.log(`ERROR model=${model.id}: ${message}`);
      this.getOutputChannel().show(true);

      // Show a user-visible dialog with the actual API error
      vscode.window.showErrorMessage(friendlyMsg);

      throw error;
    }
  }

  /** Force VS Code to re-query the model list (capabilities, limits, ids). */
  refreshModels(): void {
    this.changeEmitter.fire();
  }

  async provideTokenCount(
    _model: ZaiModel,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken
  ): Promise<number> {
    const value = typeof text === "string" ? text : messageText(text);
    return estimateTokenCount(value);
  }

  private async fetchModels(apiKey: string): Promise<string[]> {
    const shape = describeApiKey(apiKey);
    try {
      const response = await fetch(MODELS_URL, {
        headers: {
          "Authorization": `Bearer ${apiKey}`
        }
      });

      if (!response.ok) {
        // 401/403: the models endpoint may be restricted even for a valid key,
        // so keep the bundled fallback — but say *which* key was rejected.
        // Silently falling back is why a poisoned store looked like "models are
        // fine, chat is broken" in the 2026-09-14 incident.
        if (response.status === 401 || response.status === 403) {
          this.log(
            `Model list endpoint returned ${response.status} for ${formatApiKeyShape(shape, "key")} — using bundled fallback. ${describeApiKeyProblem(shape) ?? "The key may have been rotated or revoked in the Z.AI console."}`,
          );
          return [...BUNDLED_MODELS];
        }
        throw new Error(`Model list request failed (${response.status}): ${response.statusText}`);
      }

      const data = await response.json() as ModelListResponse;
      const apiIds = data.data
        ?.map((model) => model.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);

      // Merge API models with bundled models to ensure vision models always appear
      const mergedIds = new Set([...(apiIds ?? []), ...BUNDLED_MODELS]);
      return Array.from(mergedIds);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showWarningMessage(`Could not fetch Z.AI model list. Using bundled model list. ${message}`);
      return BUNDLED_MODELS;
    }
  }

}

interface RequestUsageSummary {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  finishReason?: string;
}

async function streamChatCompletions(
  url: string,
  apiKey: string,
  modelId: string,
  messages: ApiMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
  settings: ApiSettings,
  limits: ModelLimits,
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  token: vscode.CancellationToken,
  output: vscode.OutputChannel,
  onReasoningContent?: (toolCallIds: string[], reasoningContent: string) => void,
  localRequestId?: string,
  contextWindowOutputBuffer?: number,
  onTransportSummary?: (summary: TransportRequestSummary) => void,
): Promise<void> {
  const tools = mapOpenAiTools(options.tools);
  const extractor = new OpenAiResponseExtractor(
    onReasoningContent,
    (reasoningContent) => {
      if (settings.debugReasoning) {
        output.appendLine("[reasoning_content]");
        output.appendLine(reasoningContent);
        output.appendLine("[/reasoning_content]");
      }
    },
    settings.showThinking,
    settings.thinkingGranularity,
  );

  // Estimate input token usage to budget max_tokens appropriately.
  // This prevents sending a request where input + max_tokens > context window.
  // Includes the tools schemas — they are part of the server-side prompt.
  const estimatedInputTokens = estimateTotalTokens(messages) + estimateToolsTokens(options.tools);
  const maxAvailableOutput = Math.max(1024, limits.contextWindow - estimatedInputTokens);
  const requestMaxTokens = Math.min(limits.maxOutputTokens, maxAvailableOutput);

  const requestBody: Record<string, unknown> = {
    model: modelId,
    messages,
    temperature: settings.temperature,
    max_tokens: requestMaxTokens,
    stream: true,
    ...(tools.length ? { tools, tool_choice: toolChoice(options.toolMode) } : {})
  };

  // Z.AI GLM models: reasoning control is generation-aware — the user-level
  // effort (`zai.reasoningEffort`: off/low/medium/high/max) is translated per
  // model by `resolveReasoningParams` (src/reasoning.ts holds the dialect
  // table + doc evidence):
  //   glm-5.3+  forced thinking — off→low, medium→high (others pass through)
  //   glm-5.2   thinking toggle + extended reasoning_effort ("none" skips thinking)
  //   glm ≤ 5.1 thinking toggle only (reasoning_effort unsupported)
  // reasoning_content is captured by the extractor and — when
  // `zai.showThinking` is on (default) — streamed into chat wrapped in
  // <think>…</think>; debug logging via `zai.debugReasoning`.
  const reasoning = resolveReasoningParams(modelId, settings.reasoningEffort);
  if (reasoning.thinking) {
    requestBody.thinking = reasoning.thinking;
  }
  if (reasoning.reasoningEffort !== undefined) {
    requestBody.reasoning_effort = reasoning.reasoningEffort;
  }
  if (reasoning.notice) {
    output.appendLine(`[${new Date().toISOString()}] Reasoning: ${reasoning.notice}`);
  }

  if (settings.verboseLogs) {
    output.appendLine(`[${new Date().toISOString()}] Token budget: model=${modelId} input≈${estimatedInputTokens} maxOut=${requestMaxTokens} (contextWindow=${limits.contextWindow}, budgetUsed=${estimatedInputTokens + requestMaxTokens})`);
  }

  if (estimatedInputTokens >= limits.contextWindow) {
    output.appendLine(`[${new Date().toISOString()}] WARNING: Input tokens (${estimatedInputTokens}) >= context window (${limits.contextWindow}). Request may fail.`);
  }

  const startedAt = Date.now();
  const usageSummary: RequestUsageSummary = {};

  // Reasoning coalescing: VS Code 1.145 renders one collapsible block per
  // `LanguageModelThinkingPart`, so forwarding every SSE delta produced
  // hundreds of "Thought for 1s" strips. Buffer the deltas and let the
  // transport flush on size/time or at a block boundary.
  const extractStreamParts: StreamPartsExtractor = Object.assign(
    (data: unknown) => extractor.extractStreamParts(data),
    {
      flush: () => extractor.flushThinkingParts(true),
      reset: () => extractor.resetThinking(),
    },
  );

  await streamZaiResponse(
    url,
    apiKey,
    requestBody,
    progress,
    token,
    settings,
    output,
    extractStreamParts,
    extractChatCompletionParts,
    (data) => updateRequestUsageSummary(usageSummary, data),
    localRequestId,
    contextWindowOutputBuffer,
  );

  const durationMs = Date.now() - startedAt;
  const summary: TransportRequestSummary = {
    modelId,
    durationMs,
    totalBytes: 0, // Not tracked in current implementation
    totalEvents: 0,
    ...(usageSummary.promptTokens === undefined
      ? {}
      : { promptTokens: usageSummary.promptTokens }),
    ...(usageSummary.completionTokens === undefined
      ? {}
      : { completionTokens: usageSummary.completionTokens }),
    ...(usageSummary.totalTokens === undefined
      ? {}
      : { totalTokens: usageSummary.totalTokens }),
    ...(usageSummary.cachedTokens === undefined
      ? {}
      : { cachedTokens: usageSummary.cachedTokens }),
    ...(usageSummary.finishReason === undefined
      ? {}
      : { finishReason: usageSummary.finishReason }),
  };

  const usageLog = formatUsageLogLine({
    promptTokens: usageSummary.promptTokens,
    completionTokens: usageSummary.completionTokens,
    totalTokens: usageSummary.totalTokens,
    cachedTokens: usageSummary.cachedTokens,
    finishReason: usageSummary.finishReason,
  });
  if (usageLog) {
    output.appendLine(`[usage] ${usageLog}`);
  }

  onTransportSummary?.(summary);

  if (localRequestId) {
    reportUsageToContextWindowForRequest(localRequestId, {
      promptTokens: usageSummary.promptTokens,
      completionTokens: usageSummary.completionTokens,
      totalTokens: usageSummary.totalTokens,
      cachedTokens: usageSummary.cachedTokens,
      finishReason: usageSummary.finishReason,
    });
  }

  const usageParts =
    summary.errorMessage || summary.abortedReason
      ? []
      : createUsageDataParts({
          promptTokens: usageSummary.promptTokens,
          completionTokens: usageSummary.completionTokens,
          totalTokens: usageSummary.totalTokens,
          cachedTokens: usageSummary.cachedTokens,
          finishReason: usageSummary.finishReason,
        });
  for (const usagePart of usageParts) {
    if (localRequestId) {
      reportProgressWithContextWindowRequest(localRequestId, progress, usagePart);
    } else {
      progress.report(usagePart);
    }
  }

  if (localRequestId) {
    clearContextWindowRequest(localRequestId);
  }
}

function estimateTotalTokens(messages: ApiMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      total += estimateTokenCount(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text" && part.text) {
          total += estimateTokenCount(part.text);
        }
      }
    }
    // Tool calls and reasoning content also consume tokens
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        total += estimateTokenCount(tc.function.name) + estimateTokenCount(tc.function.arguments);
      }
    }
    if (msg.reasoning_content) {
      total += estimateTokenCount(msg.reasoning_content);
    }
  }
  // Note: NO blanket safety multiplier on messages — calibration against
  // real server promptTokens showed the ÷3.5 heuristic already runs ~1.19×
 // high. The 96K advertised cap for 128K models provides the remaining margin.
  return total;
}

/** Token estimate for the request-level `tools` array (schemas are sent on
 *  every request and easily add 10–20K tokens in agent mode, but were not
 *  counted by estimateTotalTokens). */
function estimateToolsTokens(tools?: readonly vscode.LanguageModelChatTool[]): number {
  if (!tools?.length) {
    return 0;
  }
  let total = 0;
  for (const tool of tools) {
    total += estimateTokenCount(tool.name ?? "");
    total += estimateTokenCount(tool.description ?? "");
    try {
      total += estimateTokenCount(JSON.stringify(tool.inputSchema ?? {}));
    } catch {
      total += 64; // non-serializable schema — flat allowance
    }
  }
  return Math.ceil(total * 1.15);
}

function mapOpenAiTools(tools: readonly vscode.LanguageModelChatTool[] | undefined): OpenAiToolDefinition[] {
  return (tools ?? []).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: "object", properties: {} }
    }
  }));
}

function toolChoice(mode: vscode.LanguageModelChatToolMode): "auto" | "required" {
  return mode === vscode.LanguageModelChatToolMode.Required ? "required" : "auto";
}

// Global request-start throttle. VS Code fires several requests in parallel
// (utility/title generation + the main chat request). The Z.AI coding endpoint
// enforces a request-rate limit (HTTP 429, error 1302 "Rate limit reached for
// requests") that bursts trip instantly. Spacing request STARTS ≥750ms apart
// defuses the burst without serializing the full streaming responses.
const MIN_REQUEST_GAP_MS = 750;
let requestStartChain: Promise<void> = Promise.resolve();
let lastThrottledRequestStart = 0;

async function throttleRequestStart(): Promise<void> {
  const prev = requestStartChain;
  let release!: () => void;
  requestStartChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  const wait = lastThrottledRequestStart + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastThrottledRequestStart = Date.now();
  release();
}

function isRateLimitError(error: Error): boolean {
  return error.message.includes("429") || /"1302"|rate limit/i.test(error.message);
}

/** Z.AI error 1305 — server-side overload ("service may be temporarily
 *  overloaded"). Distinct from 1302: this is the SERVER being out of capacity,
 *  so (a) it can outlast the 3s→15s rate-limit cadence (observed >1min on
 *  glm-4.6v-flash, 2026-09-13), and (b) aggressive parallel retries only add
 *  load to an already-dying service — hence a longer, flatter cadence and
 *  more attempts. */
function isOverloadError(error: Error): boolean {
  return /"1305"|temporarily overloaded/i.test(error.message);
}

async function streamZaiResponse(
  url: string,
  apiKey: string,
  body: unknown,
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  token: vscode.CancellationToken,
  settings: ApiSettings,
  output: vscode.OutputChannel,
  extractStreamParts: StreamPartsExtractor,
  extractFullParts: (data: unknown) => vscode.LanguageModelResponsePart[],
  onUsageData?: (data: unknown) => void,
  localRequestId?: string,
  contextWindowOutputBuffer?: number,
): Promise<void> {
  let lastError: Error | undefined;
  let maxAttempts = 1 + settings.maxRetries; // 1 initial + N retries
  // Rate-limit errors get extra patience: the Z.AI limiter window is longer
  // than the default 1s/2s backoff cadence, so short retries all fail inside
  // the same window (observed: 4 consecutive 1302 failures within 6s).
  const RATE_LIMIT_EXTRA_ATTEMPTS = 2;
  // Overloads (1305) get even more: observed outlasting the full 3s→15s
  // rate-limit chain (>1min on glm-4.6v-flash), so pace it out to ~90s.
  const OVERLOAD_EXTRA_ATTEMPTS = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (token.isCancellationRequested) {
      throw new DOMException("Request cancelled", "AbortError");
    }

    if (attempt > 0) {
      const isOverload = lastError ? isOverloadError(lastError) : false;
      const isRateLimit = lastError ? isRateLimitError(lastError) : false;
      // Overload: longer, flatter cadence (4s base, 20s cap) — hammering an
      // overloaded server harder is counterproductive. Rate limits: 3s base,
      // 15s cap. Other retryable errors keep the fast 1s cadence.
      const base = isOverload ? Math.min(4000 * 2 ** (attempt - 1), 20000)
                     : isRateLimit ? Math.min(3000 * 2 ** (attempt - 1), 15000)
                                  : Math.min(1000 * 2 ** (attempt - 1), 10000);
      const jitter = Math.random() * 500;
      const delay = base + jitter;
      const kind = isOverload ? " (overload)" : isRateLimit ? " (rate limit)" : "";
      output.appendLine(`Retry ${attempt}/${maxAttempts - 1} in ${Math.round(delay)}ms${kind} after error: ${lastError?.message}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    try {
      // Drop reasoning buffered by a failed attempt so it cannot leak into the
      // retry's stream (the buffer lives on the extractor, which is per request).
      extractStreamParts.reset?.();
      await throttleRequestStart();
      await doStreamFetch(url, apiKey, body, progress, token, settings, extractStreamParts, extractFullParts, output, onUsageData, localRequestId, contextWindowOutputBuffer);
      return; // success
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      // Don't retry on cancellation or non-retryable HTTP errors
      if (lastError.name === "AbortError" || isNonRetryableHttpError(lastError)) {
        throw lastError;
      }

      // Only retry on network-level errors or 5xx/429
      if (!isRetryableError(lastError)) {
        throw lastError;
      }

      // Grant extra attempts once we know the failure class — the original
      // budget (maxRetries) was tuned for transient 5xx, not limiter windows
      // or sustained overload.
      if (isOverloadError(lastError)) {
        maxAttempts = Math.max(maxAttempts, 1 + settings.maxRetries + OVERLOAD_EXTRA_ATTEMPTS);
      } else if (isRateLimitError(lastError)) {
        maxAttempts = Math.max(maxAttempts, 1 + settings.maxRetries + RATE_LIMIT_EXTRA_ATTEMPTS);
      }
    }
  }

  throw lastError ?? new Error(`Z.AI request failed after ${settings.maxRetries} retries`);
}

async function doStreamFetch(
  url: string,
  apiKey: string,
  body: unknown,
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  token: vscode.CancellationToken,
  settings: ApiSettings,
  extractStreamParts: StreamPartsExtractor,
  extractFullParts: (data: unknown) => vscode.LanguageModelResponsePart[],
  output: vscode.OutputChannel,
  onUsageData?: (data: unknown) => void,
  localRequestId?: string,
  contextWindowOutputBuffer?: number,
): Promise<void> {
  const controller = new AbortController();
  const cancellation = token.onCancellationRequested(() => controller.abort());

  // Per-model timeout scaling.
  // Flagship large-context models (glm-5.3/glm-5.2 at 1M, glm-5.1/glm-5/glm-5-turbo/glm-4.7 at 200K) have
  // longer cold-start and per-token latency — they need a more generous
  // inactivity threshold. Use a 1.5x multiplier for 200K+ models, 1x otherwise.
  const modelId = typeof body === "object" && body !== null && "model" in body
    ? String((body as { model: unknown }).model ?? "")
    : "";
  const limits = MODEL_LIMITS[modelId];
  const isFlagshipModel = limits !== undefined && limits.contextWindow >= 200000;
  const modelTimeoutMultiplier = isFlagshipModel ? 1.5 : 1.0;
  const effectiveConnectionTimeout = Math.min(
    300000,
    Math.round(settings.requestTimeout * modelTimeoutMultiplier)
  );

  if (settings.verboseLogs) {
    output.appendLine(
      `[${new Date().toISOString()}] Timeout config: model=${modelId || "?"} ` +
      `flagship=${isFlagshipModel} multiplier=${modelTimeoutMultiplier}× ` +
      `connectionTimeout=${effectiveConnectionTimeout}ms ` +
      `(base=${settings.requestTimeout}ms, max=300000ms)`
    );
  }

  // Connection timeout: abort if the initial connection / headers take too long.
  // This is separate from the inactivity timeout below.
  const connectionTimeoutId = setTimeout(
    () => controller.abort(new DOMException(`Connection timed out after ${effectiveConnectionTimeout}ms`, "TimeoutError")),
    effectiveConnectionTimeout
  );

  // Track the last time we received data, for inactivity detection.
  let lastActivity = Date.now();
  // Inactivity timeout: if no data arrives for this long during streaming, abort.
  // Minimum 90s (so flagship models with slow first-token latency don't get
  // killed mid-stream), max 180s, and scaled by the same model multiplier.
  const baseInactivityMs = Math.max(90000, Math.min(180000, settings.requestTimeout / 2));
  const inactivityMs = Math.min(180000, Math.round(baseInactivityMs * modelTimeoutMultiplier));
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;

  const resetInactivity = () => {
    lastActivity = Date.now();
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
    }
    inactivityTimer = setTimeout(() => {
      const inactiveFor = Date.now() - lastActivity;
      output.appendLine(`Inactivity timeout: no data for ${inactiveFor}ms (threshold: ${inactivityMs}ms)`);
      controller.abort(new DOMException(`Stream inactive for ${Math.round(inactiveFor / 1000)}s — Z.AI server stopped sending data`, "TimeoutError"));
    }, inactivityMs);
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    // Connection succeeded — clear connection timeout, start inactivity timer
    clearTimeout(connectionTimeoutId);
    resetInactivity();

    if (!response.ok) {
      // Clear inactivity timer on error path
      if (inactivityTimer) { clearTimeout(inactivityTimer); }
      const detail = await response.text();
      const code = parseApiErrorCode(detail);
      // 401/403: Z.AI's coding endpoint answers every unrecognised token with
      // a generic `{"code":"401","message":"token expired or incorrect"}`.
      // That message does NOT mean the key expired — Z.AI API keys do not
      // expire (only the optional JWT mode has an `exp`). It means the value
      // sent is not a valid key, so report exactly what was sent.
      if (response.status === 401 || response.status === 403) {
        notifyAuthFailureOnce(describeApiKey(apiKey));
        throw new Error(
          `Z.AI API request failed (${response.status}): ${detail || response.statusText}\n\n${describeKeyRejection(describeApiKey(apiKey))}`,
        );
      }
      // 429 with subscription errors — give a helpful hint
      if (response.status === 429 && code === "1311") {
        throw new Error(
          `Z.AI API request failed (429): ${detail}\n\nHint: This model may not be included in your current plan. Check your Z.AI subscription dashboard and verify the model is enabled.`
        );
      }
      throw new Error(`Z.AI API request failed (${response.status}): ${detail || response.statusText}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || !contentType.includes("text/event-stream")) {
      if (inactivityTimer) { clearTimeout(inactivityTimer); }
      const data = await response.json();
      onUsageData?.(data);
      for (const part of extractFullParts(data)) {
        if (localRequestId) {
          reportProgressWithContextWindowRequest(localRequestId, progress, part);
        } else {
          progress.report(part);
        }
      }
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (!token.isCancellationRequested) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      // Data received — reset inactivity timer
      resetInactivity();

      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";

      for (const event of events) {
        for (const part of parseServerSentEvent(event, extractStreamParts, onUsageData)) {
          if (localRequestId) {
            reportProgressWithContextWindowRequest(localRequestId, progress, part);
          } else {
            progress.report(part);
          }
        }
      }
    }

    if (inactivityTimer) { clearTimeout(inactivityTimer); }

    for (const part of parseServerSentEvent(buffer, extractStreamParts, onUsageData)) {
      if (localRequestId) {
        reportProgressWithContextWindowRequest(localRequestId, progress, part);
      } else {
        progress.report(part);
      }
    }

    // Flush reasoning still buffered by the coalescer (short tail that never
    // reached the size/time budget, e.g. a stream ending on a partial thought).
    for (const part of extractStreamParts.flush?.() ?? []) {
      if (localRequestId) {
        reportProgressWithContextWindowRequest(localRequestId, progress, part);
      } else {
        progress.report(part);
      }
    }
  } finally {
    clearTimeout(connectionTimeoutId);
    if (inactivityTimer) { clearTimeout(inactivityTimer); }
    cancellation.dispose();
  }
}

function isRetryableError(error: Error): boolean {
  // Network-level errors (fetch failed, DNS, connection refused, timeout)
  if (error.message.includes("fetch failed") || error.name === "TypeError") {
    return true;
  }
  // Timeout errors from our AbortSignal.timeout
  if (error.name === "TimeoutError") {
    return true;
  }
  // 5xx server errors and 429 rate limits
  if (/\(5\d{2}\)/.test(error.message) || error.message.includes("429")) {
    return true;
  }
  return false;
}

function isNonRetryableHttpError(error: Error): boolean {
  // 4xx client errors should not be retried — EXCEPT 429 rate limits.
  // BUG FIX (2026-09-13): the old regex /\(4[0-8]\d\)/ was meant to exclude
  // 429 but the character class applies to the SECOND digit, so "429"
  // (4, 2∈[0-8], 9) matched and every 429 threw immediately on the first
  // attempt — backoff/retry logic never ran and VS Code's own ~1.5s outer
  // retries were the only thing masking it.
  if (error.message.includes("429")) {
    return false;
  }
  return /\(4\d\d\)/.test(error.message);
}

function parseServerSentEvent(
  event: string,
  extractParts: (data: unknown) => vscode.LanguageModelResponsePart[],
  onData?: (data: unknown) => void,
): vscode.LanguageModelResponsePart[] {
  const lines = event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());

  const parts: vscode.LanguageModelResponsePart[] = [];

  for (const line of lines) {
    if (!line || line === "[DONE]") {
      continue;
    }

    try {
      const data = JSON.parse(line) as unknown;
      onData?.(data);
      parts.push(...extractParts(data));
    } catch {
      // Ignore malformed SSE lines; the API may send comments or keep-alive frames.
    }
  }

  return parts;
}

function uint8ArrayToBase64(data: Uint8Array): string {
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < data.length; i += chunkSize) {
    binary += String.fromCharCode(...data.subarray(i, Math.min(i + chunkSize, data.length)));
  }
  return btoa(binary);
}

function convertMessage(
  message: vscode.LanguageModelChatRequestMessage,
  reasoningContentByToolCallId: ReadonlyMap<string, string>,
  includeImages = false
): ApiMessage[] {
  const role = message.role === vscode.LanguageModelChatMessageRole.Assistant ? "assistant" : "user";
  const textParts: string[] = [];
  const imageParts: ApiContentPart[] = [];
  const toolCalls: OpenAiToolCall[] = [];
  const toolResults: ApiMessage[] = [];

  for (const part of message.content) {
    if (part instanceof vscode.LanguageModelToolCallPart) {
      toolCalls.push({
        id: part.callId,
        type: "function",
        function: {
          name: part.name,
          arguments: JSON.stringify(part.input ?? {})
        }
      });
      continue;
    }

    if (part instanceof vscode.LanguageModelToolResultPart) {
      toolResults.push({
        role: "tool",
        tool_call_id: part.callId,
        content: part.content.map(partToText).filter(Boolean).join("\n")
      });
      continue;
    }

    // Handle image data parts from Copilot
    if (part instanceof vscode.LanguageModelDataPart) {
      const base64 = uint8ArrayToBase64(part.data);
      const mime = part.mimeType || "image/png";
      imageParts.push({
        type: "image_url",
        image_url: {
          url: `data:${mime};base64,${base64}`,
          detail: "auto"
        }
      });
      continue;
    }

    const text = partToText(part);
    if (text) {
      textParts.push(text);
    }
  }

  // If there are images, build content as an array (OpenAI vision format).
  // Native vision models (glm-5.3-flash, glm-5v-turbo, glm-4.6v*) are expected
  // to accept image_url parts — they are multimodal per Z.AI release notes,
  // and the old blanket strip made their advertised imageInput capability
  // misleading (pixels never reached the API). For all other models the parts
  // are stripped: the coding endpoint rejects image_url with "messages.content
  // .type is invalid, allowed values: ['text']" (text-only models must go
  // through the vision bridge instead). A safety-net retry in
  // provideLanguageModelResponse strips images if the endpoint rejects them.
  if (imageParts.length > 0) {
    const content: ApiContentPart[] = [];
    if (textParts.length > 0) {
      content.push({ type: "text", text: textParts.join("\n") });
    }
    if (includeImages) {
      content.push(...imageParts);
    }
    // When !includeImages, imageParts are intentionally omitted — the Z.AI API
    // rejects image_url content type for text-only models. If images were the
    // only content, fall through to use the text-only path below.

    // Only use array content if we actually have multiple text parts;
    // otherwise use plain string for maximum API compatibility.
    const effectiveContent: string | ApiContentPart[] | null =
      content.length === 0 ? null
      : content.length === 1 && content[0].type === "text" ? (content[0].text ?? "")
      : content;

    if (role === "assistant" && toolCalls.length) {
      return [{
        role,
        content: effectiveContent,
        reasoning_content: reasoningForToolCalls(toolCalls, reasoningContentByToolCallId),
        tool_calls: toolCalls
      }];
    }

    if (toolResults.length) {
      return [{ role, content: effectiveContent }, ...toolResults];
    }

    return [{ role, content: effectiveContent }];
  }

  const content = textParts.join("\n");

  if (role === "assistant" && toolCalls.length) {
    return [{
      role,
      content: content || null,
      reasoning_content: reasoningForToolCalls(toolCalls, reasoningContentByToolCallId),
      tool_calls: toolCalls
    }];
  }

  if (toolResults.length) {
    return content ? [{ role, content }, ...toolResults] : toolResults;
  }

  return [{ role, content }];
}

function reasoningForToolCalls(
  toolCalls: OpenAiToolCall[],
  reasoningContentByToolCallId: ReadonlyMap<string, string>
): string | undefined {
  const reasoning = toolCalls
    .map((toolCall) => reasoningContentByToolCallId.get(toolCall.id))
    .filter((value): value is string => Boolean(value?.trim()));

  return reasoning.length ? reasoning.join("\n") : undefined;
}

function updateRequestUsageSummary(
  summary: RequestUsageSummary,
  data: unknown,
): void {
  if (!isRecord(data)) {
    return;
  }

  const usage = isRecord(data.usage) ? data.usage : undefined;
  if (usage) {
    const promptTokens =
      typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
    const completionTokens =
      typeof usage.completion_tokens === "number"
        ? usage.completion_tokens
        : undefined;
    const totalTokens =
      typeof usage.total_tokens === "number" ? usage.total_tokens : undefined;
    const promptTokenDetails = isRecord(usage.prompt_tokens_details)
      ? usage.prompt_tokens_details
      : undefined;
    const cachedTokens =
      promptTokenDetails &&
      typeof promptTokenDetails.cached_tokens === "number"
        ? promptTokenDetails.cached_tokens
        : undefined;

    if (promptTokens !== undefined) {
      summary.promptTokens = promptTokens;
    }
    if (completionTokens !== undefined) {
      summary.completionTokens = completionTokens;
    }
    if (totalTokens !== undefined) {
      summary.totalTokens = totalTokens;
    }
    if (cachedTokens !== undefined) {
      summary.cachedTokens = cachedTokens;
    }
  }

  const firstChoice =
    Array.isArray(data.choices) && isRecord(data.choices[0])
      ? data.choices[0]
      : undefined;
  if (firstChoice && typeof firstChoice.finish_reason === "string") {
    summary.finishReason = firstChoice.finish_reason;
  }
}

function messageText(message: vscode.LanguageModelChatRequestMessage): string {
  return message.content.map(partToText).filter(Boolean).join("\n");
}

function partToText(part: vscode.LanguageModelInputPart | unknown): string {
  if (part instanceof vscode.LanguageModelTextPart) {
    return part.value;
  }

  if (part instanceof vscode.LanguageModelToolResultPart) {
    return part.content.map(partToText).filter(Boolean).join("\n");
  }

  if (part instanceof vscode.LanguageModelToolCallPart) {
    return `[Tool call: ${part.name} ${JSON.stringify(part.input)}]`;
  }

  if (typeof part === "string") {
    return part;
  }

  return "";
}

function normalizeMessages(messages: ApiMessage[]): ApiMessage[] {
  const normalized: ApiMessage[] = [];

  for (const message of messages) {
    if (!hasMessagePayload(message)) {
      continue;
    }

    const previous = normalized.at(-1);
    const canMerge = previous?.role === message.role
      && message.role !== "tool"
      && !previous.tool_calls
      && !message.tool_calls
      && typeof previous.content === "string"
      && typeof message.content === "string";
    if (canMerge) {
      previous.content = `${previous.content ?? ""}\n\n${message.content ?? ""}`.trim();
    } else {
      normalized.push({ ...message });
    }
  }

  if (normalized[0]?.role === "assistant") {
    normalized.unshift({
      role: "user",
      content: "Continue the conversation based on the prior assistant message."
    });
  }

  return normalized.length ? normalized : [{ role: "user", content: "" }];
}

function hasMessagePayload(message: ApiMessage): boolean {
  if (message.tool_calls?.length || message.tool_call_id) {
    return true;
  }

  if (Array.isArray(message.content)) {
    return message.content.length > 0;
  }

  return typeof message.content === "string" && message.content.trim().length > 0;
}

/**
 * Stream-part extractor with an optional end-of-stream flush.
 *
 * `flush` drains reasoning still held by the coalescer; `reset` drops it when
 * an attempt fails before the retry starts.
 */
type StreamPartsExtractor = ((
  data: unknown,
) => vscode.LanguageModelResponsePart[]) & {
  flush?: () => vscode.LanguageModelResponsePart[];
  reset?: () => void;
};

class OpenAiResponseExtractor {
  private readonly pendingToolCalls = new Map<number, PendingToolCall>();
  private reasoningContent = "";
  // Tracks whether we're inside a <think> block that leaked into `content`.
  // Persists across stream chunks since <think> and </think> can arrive separately.
  private insideThinkBlock = false;
  private pendingContentBuffer = "";
  // Reasoning coalescer — VS Code renders one collapsible block per thinking
  // part. Forwarding every SSE delta ungrouped produced hundreds of
  // "Thought for 1s" strips; `zai.thinkingGranularity` picks the grouping.
  private readonly thinking: ThinkingBuffer;
  // Stable id for every thinking part of this response: lets the host append
  // consecutive parts into a single reasoning block instead of splitting them.
  private readonly thinkingPartId = createThinkingPartId();

  constructor(
    private readonly onReasoningContent?: (toolCallIds: string[], reasoningContent: string) => void,
    private readonly onReasoningDebug?: (reasoningContent: string) => void,
    /** When true, reasoning_content is emitted as LanguageModelThinkingPart chunks. */
    private readonly showThinking = false,
    /** `coalesced` (default) buffers deltas; `per-delta` emits every delta. */
    granularity: ThinkingGranularity = DEFAULT_THINKING_GRANULARITY,
  ) {
    this.thinking = createThinkingBuffer(granularity);
  }

  /** Whether a thinking part was emitted (to avoid mixing fallback text). */
  private thinkOpened = false;

  extractStreamParts(data: unknown): vscode.LanguageModelResponsePart[] {
    if (!isRecord(data) || !Array.isArray(data.choices)) {
      return [];
    }

    const first = data.choices[0];
    if (!isRecord(first)) {
      return [];
    }

    const parts: vscode.LanguageModelResponsePart[] = [];
    const delta = first.delta;
    if (isRecord(delta)) {
      // Reasoning deltas are buffered and emitted as coalesced thinking parts
      // when `zai.showThinking` is on, and always accumulated for debug
      // logging / tool-call context regardless.
      const reasoningDelta = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
      if (reasoningDelta) {
        this.reasoningContent += reasoningDelta;
        if (this.showThinking) {
          this.thinking.append(reasoningDelta);
          parts.push(...this.flushThinkingParts(false));
        }
      }
      if (typeof delta.content === "string" && delta.content) {
        // Boundary: visible content starts, so close the reasoning block first
        // (otherwise the host finalizes it and the next delta opens a new one).
        parts.push(...this.flushThinkingParts(true));
        // Defensive: some Z.AI API versions leak reasoning into `content` instead
        // of `reasoning_content` when thinking isn't properly disabled.
        // Filter out <think>...</think> blocks that may appear inline.
        const filteredContent = this.filterThinkingFromContent(delta.content);
        if (filteredContent) {
          parts.push(new vscode.LanguageModelTextPart(filteredContent));
        }
      }
      this.collectOpenAiToolCalls(delta.tool_calls);
    }

    if (first.finish_reason === "tool_calls") {
      parts.push(...this.flushThinkingParts(true));
      parts.push(...this.flushToolCalls());
    }

    // Flush accumulated reasoning on normal completion too, so it doesn't leak
    // into the next request's context via stale state.
    if (first.finish_reason === "stop" && this.reasoningContent.trim()) {
      parts.push(...this.flushThinkingParts(true));
      this.onReasoningDebug?.(this.reasoningContent);
      this.thinkOpened = false;
      this.reasoningContent = "";
    }

    return parts;
  }

  /**
   * Emit buffered reasoning as at most one `LanguageModelThinkingPart`.
   *
   * `force` is used at block boundaries (first content delta, `finish_reason`,
   * tool-call flush, end of stream).
   */
  flushThinkingParts(force = false): vscode.LanguageModelResponsePart[] {
    if (!this.showThinking) {
      this.thinking.reset();
      return [];
    }

    const chunk = this.thinking.take(force);
    if (!chunk) {
      return [];
    }

    const part = createThinkingPart(chunk, this.thinkingPartId);
    if (!part) {
      // Host lacks the proposed API — drop the chunk (raw <think> text is
      // never emitted; it would render as literal text).
      return [];
    }

    this.thinkOpened = true;
    return [part];
  }

  /** Drop buffered reasoning after a failed attempt (retry path). */
  resetThinking(): void {
    this.thinking.reset();
  }

  private collectOpenAiToolCalls(toolCalls: unknown): void {
    if (!Array.isArray(toolCalls)) {
      return;
    }

    for (const toolCall of toolCalls) {
      if (!isRecord(toolCall)) {
        continue;
      }

      const index = typeof toolCall.index === "number" ? toolCall.index : this.pendingToolCalls.size;
      const pending = this.pendingToolCalls.get(index) ?? { id: "", name: "", arguments: "" };
      if (typeof toolCall.id === "string") {
        pending.id = toolCall.id;
      }

      const fn = toolCall.function;
      if (isRecord(fn)) {
        if (typeof fn.name === "string") {
          pending.name += fn.name;
        }
        if (typeof fn.arguments === "string") {
          pending.arguments += fn.arguments;
        }
      }

      this.pendingToolCalls.set(index, pending);
    }
  }

  /**
   * Filters leaked thinking/reasoning content from the `delta.content` stream.
   *
   * Some Z.AI API versions (especially Coding Plan endpoint) may ignore
   * `thinking: { type: "disabled" }` and emit reasoning inside `<think>...</think>`
   * tags within the `content` field instead of the proper `reasoning_content` field.
   *
   * This method handles:
   * - Complete `<think>...</think>` blocks within a single chunk
   * - Streaming: `<think>` opening tag in one chunk, content in subsequent chunks,
   *   `</think>` closing tag in a later chunk
   * - Captured thinking text into `reasoningContent` for debug logging
   */
  private filterThinkingFromContent(content: string): string {
    this.pendingContentBuffer += content;
    let output = "";

    while (this.pendingContentBuffer.length > 0) {
      if (this.insideThinkBlock) {
        // Looking for </think> closing tag
        const closeIdx = this.pendingContentBuffer.indexOf("</think>");
        if (closeIdx === -1) {
          // No closing tag yet — entire buffer is thinking content.
          // Keep a small tail in case </think> is split across chunks.
          const safeLength = Math.max(0, this.pendingContentBuffer.length - 8);
          if (safeLength > 0) {
            const thinking = this.pendingContentBuffer.slice(0, safeLength);
            this.reasoningContent += thinking;
            this.pendingContentBuffer = this.pendingContentBuffer.slice(safeLength);
          }
          break;
        }
        // Found closing tag — everything before it is thinking
        const thinking = this.pendingContentBuffer.slice(0, closeIdx);
        if (thinking) {
          this.reasoningContent += thinking;
        }
        this.pendingContentBuffer = this.pendingContentBuffer.slice(closeIdx + 8);
        this.insideThinkBlock = false;
      } else {
        // Looking for <think> opening tag
        const openIdx = this.pendingContentBuffer.indexOf("<think>");
        if (openIdx === -1) {
          // No opening tag — check if buffer ends with partial "<think"
          const partialTag = partialOpenTagLength(this.pendingContentBuffer);
          if (partialTag > 0) {
            // Output everything except the potential partial tag
            output += this.pendingContentBuffer.slice(0, this.pendingContentBuffer.length - partialTag);
            this.pendingContentBuffer = this.pendingContentBuffer.slice(this.pendingContentBuffer.length - partialTag);
          } else {
            output += this.pendingContentBuffer;
            this.pendingContentBuffer = "";
          }
          break;
        }
        // Found opening tag — output everything before it
        output += this.pendingContentBuffer.slice(0, openIdx);
        this.pendingContentBuffer = this.pendingContentBuffer.slice(openIdx + 7);
        this.insideThinkBlock = true;
      }
    }

    return output;
  }

  private flushToolCalls(): vscode.LanguageModelResponsePart[] {
    const parts: vscode.LanguageModelResponsePart[] = [];
    this.thinkOpened = false;
    const toolCalls = Array.from(this.pendingToolCalls.values())
      .filter((toolCall) => toolCall.name);
    parts.push(...toolCalls
      .map((toolCall, index) => new vscode.LanguageModelToolCallPart(
        toolCall.id || `zai-tool-${Date.now()}-${index}`,
        toolCall.name,
        parseToolInput(toolCall.arguments)
      )));

    if (this.reasoningContent.trim()) {
      this.onReasoningDebug?.(this.reasoningContent);
      this.onReasoningContent?.(toolCalls.map((toolCall) => toolCall.id), this.reasoningContent);
    }

    this.pendingToolCalls.clear();
    this.reasoningContent = "";
    return parts;
  }
}

/**
 * Guarded factory for the proposed `vscode.LanguageModelThinkingPart`.
 *
 * Returns undefined when the API is unavailable on this host — the caller then
 * drops the reasoning chunk from the visible stream (raw <think> text is never
 * emitted; it renders as literal text in Copilot Chat).
 *
 * Pattern from `opencode-copilot-chat` src/transports/streamParts.ts.
 * Never throws: an emit failure must not break the visible response.
 */
function createThinkingPart(value: string, id?: string): vscode.LanguageModelResponsePart | undefined {
  const ctor = (
    vscode as unknown as { LanguageModelThinkingPart?: unknown }
  ).LanguageModelThinkingPart;
  if (typeof ctor !== "function") {
    return undefined;
  }
  try {
    // `id` groups consecutive parts into one reasoning block in the host UI.
    return new (ctor as new (v: string | string[], id?: string) => vscode.LanguageModelResponsePart)(value, id);
  } catch {
    // Older/other hosts may only accept the value argument.
    try {
      return new (ctor as new (v: string | string[]) => vscode.LanguageModelResponsePart)(value);
    } catch {
      return undefined;
    }
  }
}

let thinkingPartSequence = 0;

/** Fresh stable id for one response's reasoning block(s). */
function createThinkingPartId(): string {
  thinkingPartSequence += 1;
  return `zai-thinking-${Date.now().toString(36)}-${thinkingPartSequence.toString(36)}`;
}

/**
 * Checks if the buffer ends with a partial `<think>` opening tag.
 * Returns the length of the partial match (0 if none).
 * Example: "Hello<thin" → returns 4 (matches "<thin", partial of "<think>")
 */
function partialOpenTagLength(buffer: string): number {
  const tag = "<think>";
  for (let i = 1; i < tag.length; i++) {
    const suffix = tag.slice(0, i);
    if (buffer.endsWith(suffix)) {
      return i;
    }
  }
  return 0;
}

function extractChatCompletionParts(data: unknown): vscode.LanguageModelResponsePart[] {
  if (!isRecord(data) || !Array.isArray(data.choices)) {
    return [];
  }

  const first = data.choices[0];
  if (!isRecord(first)) {
    return [];
  }

  const parts: vscode.LanguageModelResponsePart[] = [];
  const message = first.message;
  if (isRecord(message)) {
    if (typeof message.content === "string") {
      // Strip any leaked <think>...</think> blocks from non-streaming responses
      const cleaned = message.content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      if (cleaned) {
        parts.push(new vscode.LanguageModelTextPart(cleaned));
      }
    }
    for (const toolCallPart of toolCallPartsFromOpenAiMessage(message.tool_calls, typeof message.reasoning_content === "string" ? message.reasoning_content : undefined)) {
      parts.push(toolCallPart);
    }
  }

  if (typeof first.text === "string") {
    parts.push(new vscode.LanguageModelTextPart(first.text));
  }

  return parts;
}

function toolCallPartsFromOpenAiMessage(toolCalls: unknown, _reasoningContent?: string): vscode.LanguageModelToolCallPart[] {
  if (!Array.isArray(toolCalls)) {
    return [];
  }

  return toolCalls
    .filter(isRecord)
    .map((toolCall, index) => {
      const fn = toolCall.function;
      const id = typeof toolCall.id === "string" ? toolCall.id : `zai-tool-${Date.now()}-${index}`;
      const name = isRecord(fn) && typeof fn.name === "string" ? fn.name : "";
      const args = isRecord(fn) && typeof fn.arguments === "string" ? fn.arguments : "{}";
      return name ? new vscode.LanguageModelToolCallPart(id, name, parseToolInput(args)) : undefined;
    })
    .filter((part): part is vscode.LanguageModelToolCallPart => Boolean(part));
}

function parseToolInput(value: string): object {
  if (!value.trim()) {
    return {};
  }

  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** QuickPick entries for the reasoning-effort picker (cheapest first). */
const REASONING_EFFORT_ITEMS: ReadonlyArray<vscode.QuickPickItem & { effort: ReasoningEffort }> = [
  {
    effort: "off",
    label: "$(circle-slash) Off",
    description: "Thinking disabled — cheapest & fastest",
    detail: "glm-5.2 and below: thinking fully disabled. glm-5.3 cannot disable thinking, so it runs at 'low' instead.",
  },
  {
    effort: "low",
    label: "$(zap) Low",
    description: "Lightweight reasoning",
    detail: "Big quota saver for chat, Q&A and simple edits. glm ≤ 5.1: thinking simply on (no effort levels).",
  },
  {
    effort: "medium",
    label: "$(pulse) Medium",
    description: "Balanced reasoning",
    detail: "glm-5.2: accepted (server maps to 'high'). glm-5.3: sent as 'high'. glm ≤ 5.1: thinking on.",
  },
  {
    effort: "high",
    label: "$(rocket) High",
    description: "Enhanced reasoning",
    detail: "Good default for coding tasks (previously the extension default for glm-5.3).",
  },
  {
    effort: "max",
    label: "$(flame) Max",
    description: "Deepest reasoning (server default)",
    detail: "Slowest and most tokens — reserve for hard problems.",
  },
];

/** Command handler: pick a reasoning effort level and persist it globally. */
async function showReasoningEffortPicker(): Promise<void> {
  const config = vscode.workspace.getConfiguration("zai");
  const currentRaw = config.get<unknown>("reasoningEffort", "off");
  const current = isReasoningEffort(currentRaw) ? currentRaw : "off";

  const picked = await vscode.window.showQuickPick(
    REASONING_EFFORT_ITEMS.map((item) => ({ ...item, picked: item.effort === current })),
    {
      title: "Z.AI: Reasoning Effort",
      placeHolder: "Select reasoning effort for GLM models (persists globally)",
    },
  );
  if (!picked) {
    return;
  }

  await config.update("reasoningEffort", picked.effort, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    `Z.AI reasoning effort set to '${picked.effort}'.`,
  );
}

function getSettings(): ApiSettings {
  const config = vscode.workspace.getConfiguration("zai");
  const reasoningEffortRaw = config.get<unknown>("reasoningEffort", "off");
  const thinkingGranularityRaw = config.get<unknown>("thinkingGranularity", DEFAULT_THINKING_GRANULARITY);

  return {
    temperature: config.get("temperature", 0.2),
    maxOutputTokensOverride: config.get("maxTokens", 0),
    maxInputTokensOverride: config.get("maxInputTokens", 0),
    debugReasoning: config.get("debugReasoning", false),
    showThinking: config.get("showThinking", true),
    thinkingGranularity: isThinkingGranularity(thinkingGranularityRaw)
      ? thinkingGranularityRaw
      : DEFAULT_THINKING_GRANULARITY,
    verboseLogs: config.get("verboseLogs", false),
    requestTimeout: config.get("requestTimeout", 120000),
    maxRetries: config.get("maxRetries", 2),
    reasoningEffort: isReasoningEffort(reasoningEffortRaw) ? reasoningEffortRaw : "off"
  };
}

function modelLimits(modelId: string, settings = getSettings()): ModelLimits {
  const limits = MODEL_LIMITS[modelId] ?? DEFAULT_MODEL_LIMITS;
  const contextWindow = positiveOverride(settings.maxInputTokensOverride) ?? limits.contextWindow;
  const maxOutputTokens = positiveOverride(settings.maxOutputTokensOverride) ?? limits.maxOutputTokens;

  // The context window is the TOTAL token budget (input + output).
  // Advertised max input = context window minus a reserve for output.
  // This tells VS Code when to start compacting the conversation.
  // Small-context models (128K tier, e.g. glm-4.5-flash) get an extra safety
  // margin (75% of the window) because the char-based token estimator
  // systematically under-counts code/JSON-heavy prompts — server-side limit
  // hits (Z.AI error 1261 "Prompt exceeds max length") before VS Code compacts.
  const outputReserve = Math.min(maxOutputTokens, OUTPUT_TOKEN_RESERVE);
  const smallContextCap = contextWindow <= 131072 ? Math.floor(contextWindow * 0.75) : Infinity;
  const advertisedMaxInputTokens = Math.max(1, Math.min(contextWindow - outputReserve, smallContextCap));
  const advertisedMaxOutputTokens = Math.max(1, outputReserve);

  return {
    contextWindow,
    maxOutputTokens: Math.min(maxOutputTokens, contextWindow),
    advertisedContextWindow: contextWindow,
    advertisedMaxInputTokens,
    advertisedMaxOutputTokens
  };
}

function estimateTokenCount(value: string): number {
  if (!value) {
    return 0;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return 0;
  }

  // NOTE: do NOT collapse internal whitespace — tokenizers count indentation
  // and separators in code/JSON tool results. Collapsing them caused the old
  // estimator to under-count by 20–30%.
  const cjkCharacters = trimmed.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/gu)?.length ?? 0;
  const words = trimmed.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/gu)?.length ?? 0;
  // chars ÷ 3.5: calibrated against real server telemetry (2026-09-13,
  // glm-4.5-flash agent session): chars÷3 × 1.15 over-counted ~1.59×
  // (est 106K vs real promptTokens 66.7K). ÷3.5 without the message
  // multiplier lands at ~1.19× — enough safety margin below the server-side
  // prompt limit (error 1261) without triggering premature compaction.
  const charEstimate = Math.ceil(trimmed.length / 3.5);

  return Math.max(1, Math.ceil(Math.max(words * 1.15, charEstimate, cjkCharacters)));
}

function positiveOverride(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function modelCapabilities(modelId?: string): CopilotCompatibleCapabilities {
  const isVision = modelId ? VISION_MODELS.has(modelId) : false;
  // With the vision bridge enabled, EVERY model accepts image input: images
  // are converted to text evidence at request time (the coding endpoint stays
  // text-only). Without this, VS Code hides the attach/paste UI and the
  // bridge could never fire — the same trap Codex hits with
  // input_modalities:["text"] blocking Ctrl+V for text-only models.
  const bridgeEnabled = isVisionBridgeEnabled();

  return {
    imageInput: isVision || bridgeEnabled,
    toolCalling: 128,
    supportsImageToText: isVision || bridgeEnabled,
    supportsToolCalling: true
  };
}

function parseApiErrorCode(detail: string): string | undefined {
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    if (parsed?.error && typeof parsed.error === "object") {
      const err = parsed.error as Record<string, unknown>;
      return typeof err.code === "string" ? err.code : undefined;
    }
  } catch {
    // Not JSON, ignore
  }
  return undefined;
}

/**
 * Actionable explanation for a rejected API key, shown to the user.
 *
 * Z.AI's coding endpoint answers any unrecognised token with
 * `{"error":{"code":"401","message":"token expired or incorrect"}}` — verified
 * by probing four malformed tokens, all of which produced that exact body
 * (2026-09-14). Z.AI API keys have no expiry (only the optional JWT mode
 * carries an `exp`), so the message means "this is not a valid key". Saying so
 * explicitly, and reporting the *shape* of what was sent, turns a dead end into
 * a one-step fix.
 */
function describeKeyRejection(shape: ApiKeyShape): string {
  const problem = describeApiKeyProblem(shape);
  return (
    `Z.AI rejected the API key. "token expired or incorrect" is Z.AI's generic ` +
    `message for an unrecognised token — Z.AI API keys do not expire. ` +
    `This extension sent ${formatApiKeyShape(shape, "key")}` +
    (problem ? `, and ${problem}` : "") +
    `. Run 'Z.AI: Set / Update API Key' to store the current key from z.ai, then retry.`
  );
}

/** Once per session: offer the fix for a rejected key instead of only text. */
let authFailureNotified = false;

function notifyAuthFailureOnce(shape: ApiKeyShape): void {
  if (authFailureNotified) {
    return;
  }
  authFailureNotified = true;
  const problem = describeApiKeyProblem(shape);
  void vscode.window
    .showErrorMessage(
      `Z.AI rejected the stored API key (${formatApiKeyShape(shape)})` +
        (problem ? ` — ${problem}` : "") +
        `. Z.AI keys do not expire, so the stored value is no longer a valid key.`,
      "Set / Update API Key",
      "Show stored key info",
    )
    .then((choice) => {
      if (choice === "Set / Update API Key") {
        void vscode.commands.executeCommand("zai.setApiKey");
      } else if (choice === "Show stored key info") {
        void vscode.commands.executeCommand("zai.manage");
      }
    });
}

function formatModelName(modelId: string): string {
  return modelId
    .split("-")
    .map((part) => part.toUpperCase() === part ? part : part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
