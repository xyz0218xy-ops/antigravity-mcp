import { logger } from "../logger.js";
import { ThinkingProvider } from "../providers/base.js";
import { QuotaLedger } from "../quota/ledger.js";
import {
  ALL_POOL_IDS,
  AppConfig,
  HandoffPacket,
  PoolAuthRequiredError,
  PoolId,
  PoolQuotaExhaustedError,
  SessionRecord,
  ThinkRequest,
  ThinkResult,
  TransportId,
} from "../types.js";
import {
  buildFollowUpPrompt,
  buildHandoffSummaryPrompt,
  buildNativeFollowUpPrompt,
  buildResumePrompt,
  buildThinkingPrompt,
  parseHandoffPacketFromSummary,
  parseThinkingOutput,
} from "./prompts.js";
import { SessionStore } from "./session-store.js";

export interface OrchestratorDeps {
  config: AppConfig;
  ledger: QuotaLedger;
  sessions: SessionStore;
  providers: Partial<Record<PoolId, ThinkingProvider>>;
}

export class PoolOrchestrator {
  private readonly config: AppConfig;
  private readonly ledger: QuotaLedger;
  private readonly sessions: SessionStore;
  private readonly providers: Partial<Record<PoolId, ThinkingProvider>>;

  constructor(deps: OrchestratorDeps) {
    this.config = deps.config;
    this.ledger = deps.ledger;
    this.sessions = deps.sessions;
    this.providers = deps.providers;
  }

  private orderedCandidates(preferred?: PoolId): PoolId[] {
    const base = [...this.config.priority];
    for (const p of ALL_POOL_IDS) {
      if (!base.includes(p)) base.push(p);
    }
    if (preferred) {
      return [preferred, ...base.filter((p) => p !== preferred)];
    }
    return base;
  }

  private pickEligiblePool(preferred?: PoolId, exclude: Set<PoolId> = new Set()): PoolId | null {
    for (const pool of this.orderedCandidates(preferred)) {
      if (exclude.has(pool)) continue;
      if (!this.providers[pool]) continue;
      if (this.ledger.canAcceptThinking(pool)) {
        return pool;
      }
    }
    return null;
  }

  private describeEnabledPoolsSummary(): string {
    const parts: string[] = [];
    for (const p of ALL_POOL_IDS) {
      if (this.ledger.isEnabled(p) && this.providers[p]) {
        parts.push(`${p}(剩余 ${this.ledger.getRemaining(p)})`);
      }
    }
    return parts.length > 0 ? parts.join("、") : "无已启用的外部池子";
  }

  private async summarizeForHandoff(
    pool: PoolId,
    session: SessionRecord,
    nextTarget: PoolId | "antigravity"
  ): Promise<HandoffPacket> {
    const draft = session.accumulatedThinking || session.handoffPacket?.accumulatedDraft || "";
    const provider = this.providers[pool];
    if (provider && this.ledger.canSummarize(pool)) {
      try {
        const prompt = buildHandoffSummaryPrompt(session.originalTask, draft);
        const res = await provider.summarize(prompt, {
          timeoutMs: Math.min(this.config.browser.responseTimeoutMs, 60_000),
        });
        const updatedState = this.ledger.consume(pool, 1);
        const packet = parseHandoffPacketFromSummary(
          session.sessionId,
          session.originalTask,
          pool,
          res.text,
          draft
        );
        this.sessions.setHandoffPacket(session, packet);
        session.history.push({
          timestamp: new Date().toISOString(),
          fromPool: pool,
          toPool: nextTarget,
          transport: res.transport,
          reason: "low_quota_summarize_handoff",
          remainingAfter: updatedState.remaining,
        });
        this.sessions.save(session);
        return packet;
      } catch (err) {
        logger.warn("Summarization failed, building local fallback HandoffPacket", {
          pool,
          error: err instanceof Error ? err.message : String(err),
        });
        if (err instanceof PoolQuotaExhaustedError) {
          this.ledger.markExhausted(pool, err.message);
        }
      }
    }

    const fallbackPacket = parseHandoffPacketFromSummary(
      session.sessionId,
      session.originalTask,
      pool,
      draft.slice(-800) || "额度耗尽前尚未产生有效文本。",
      draft
    );
    this.sessions.setHandoffPacket(session, fallbackPacket);
    return fallbackPacket;
  }

  private buildAntigravityFallbackResult(
    session: SessionRecord,
    reason: string,
    latestParts: string[] = []
  ): ThinkResult {
    session.status = "fallback_to_antigravity";
    this.sessions.save(session);

    const quota = this.ledger.getStatus();
    const packet = session.handoffPacket;
    const summaryText = packet
      ? `【接力交接摘要 (${packet.sourcePool})】\n${packet.summary}\n\n下一步：${packet.nextStep}`
      : session.accumulatedThinking ||
        `已启用的外部池子均已低于安全阈值(${quota.threshold})或暂不可用，尚未生成外部草稿。`;

    return {
      status: "fallback_to_antigravity",
      sessionId: session.sessionId,
      activePool: "antigravity",
      transportUsed: "antigravity",
      latestThinking: latestParts.join("\n\n---\n") || summaryText,
      thinkingOutput: summaryText,
      handoffPacket: packet,
      handoffHistory: session.history,
      quota,
      instructionForAntigravity: `${reason} 请由 Antigravity 基于 handoffPacket / thinkingOutput 直接补完剩余思考并开始本地编码与验证。`,
    };
  }

  async think(req: ThinkRequest): Promise<ThinkResult> {
    const cleanTask = req.task.trim();
    if (!cleanTask) {
      throw new Error("Task must not be empty.");
    }

    // If caller didn't pass session_id (e.g. after /compact or restart), auto-resume latest session for this workspace
    const matchedByWorkspace =
      !req.sessionId && req.workspace ? this.sessions.findLatestByWorkspace(req.workspace) : null;
    const session = matchedByWorkspace
      ? matchedByWorkspace
      : this.sessions.getOrCreate(req.sessionId, cleanTask, req.workspace);

    if (matchedByWorkspace) {
      logger.info("Auto-resumed existing session by workspace", {
        workspace: req.workspace,
        sessionId: session.sessionId,
        poolUrls: session.poolUrls ?? {},
      });
    }
    const excludedPools = new Set<PoolId>();
    const currentCallOutputs: string[] = [];
    let authFailureCount = 0;
    let lastAuthFailureUrl: string | null = null;
    const activeThreshold = this.ledger.getThreshold();

    if (req.forceHandoff && session.lastPool) {
      excludedPools.add(session.lastPool);
    }

    let currentPool = this.pickEligiblePool(req.preferredPool, excludedPools);

    // Pre-flight low-quota handoff summary if the session's previous pool just dropped below threshold
    if (
      session.lastPool &&
      session.lastPool !== currentPool &&
      !this.ledger.canAcceptThinking(session.lastPool) &&
      session.accumulatedThinking &&
      !session.handoffPacket
    ) {
      logger.info("Pre-flight low-quota handoff summary from previous session pool", {
        sessionId: session.sessionId,
        lastPool: session.lastPool,
        remaining: this.ledger.getRemaining(session.lastPool),
      });
      await this.summarizeForHandoff(
        session.lastPool,
        session,
        currentPool ?? "antigravity"
      );
      // Re-pick in case currentPool wasn't set
      currentPool = this.pickEligiblePool(req.preferredPool, excludedPools);
    } else if (req.forceHandoff && session.lastPool && !session.handoffPacket && session.accumulatedThinking) {
      await this.summarizeForHandoff(session.lastPool, session, currentPool ?? "antigravity");
    }

    if (!currentPool) {
      return this.buildAntigravityFallbackResult(
        session,
        `所有已启用的外部池子 [${this.describeEnabledPoolsSummary()}] 均低于阈值 ${activeThreshold} 或处于冷却中。`
      );
    }

    let handoffs = 0;
    let samePoolContinues = 0;
    const maxSamePoolContinues = 2;
    const maxAttempts = this.config.maxHandoffs + maxSamePoolContinues + 2;
    let effectiveTask = cleanTask;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const provider = this.providers[currentPool]!;
      if (req.chatUrl && req.chatUrl.trim()) {
        this.sessions.setPoolUrl(session, currentPool, req.chatUrl);
      }
      const savedChatUrl = session.poolUrls?.[currentPool];
      const prompt = session.handoffPacket
        ? buildResumePrompt(effectiveTask, session.handoffPacket, req.context)
        : savedChatUrl
          ? buildNativeFollowUpPrompt(effectiveTask, req.context)
          : session.accumulatedThinking.trim()
            ? buildFollowUpPrompt(session, effectiveTask, req.context)
            : buildThinkingPrompt(effectiveTask, req.context);

      try {
        logger.info("Dispatching thinking task to external pool", {
          sessionId: session.sessionId,
          pool: currentPool,
          attempt,
          reusingChatUrl: Boolean(savedChatUrl),
          hasHandoffPacket: Boolean(session.handoffPacket),
          hasPriorHistory: Boolean(session.accumulatedThinking),
          remainingBefore: this.ledger.getRemaining(currentPool),
        });

        const rawResult = await provider.think(prompt, {
          timeoutMs: this.config.browser.responseTimeoutMs,
          stabilityMs: this.config.browser.stabilityMs,
          chatUrl: savedChatUrl,
          startNewChat: !savedChatUrl,
        });

        if (rawResult.chatUrl) {
          this.sessions.setPoolUrl(session, currentPool, rawResult.chatUrl);
        }

        const parsed = parseThinkingOutput(rawResult.text);
        const updatedQuota = this.ledger.consume(currentPool, 1);
        if (parsed.cleanText) {
          currentCallOutputs.push(parsed.cleanText);
        }

        const wasResumed = Boolean(session.handoffPacket);
        this.sessions.appendTurn(
          session,
          {
            timestamp: new Date().toISOString(),
            fromPool: session.lastPool ?? "none",
            toPool: currentPool,
            transport: rawResult.transport,
            reason: wasResumed
              ? "resumed_from_handoff"
              : session.turns && session.turns.length > 0
                ? "session_followup"
                : "primary_think",
            remainingAfter: updatedQuota.remaining,
          },
          parsed.cleanText,
          currentPool,
          rawResult.transport,
          cleanTask
        );

        if (rawResult.partialResponse) {
          const partialPacket = parseHandoffPacketFromSummary(
            session.sessionId,
            session.originalTask,
            currentPool,
            `网页响应超时，以下内容可能不完整：\n${parsed.cleanText.slice(-1200)}`,
            session.accumulatedThinking
          );
          this.sessions.setHandoffPacket(session, partialPacket);
          excludedPools.add(currentPool);
          const nextPool =
            handoffs < this.config.maxHandoffs
              ? this.pickEligiblePool(undefined, excludedPools)
              : undefined;
          if (nextPool) {
            currentPool = nextPool;
            samePoolContinues = 0;
            effectiveTask = cleanTask;
            handoffs++;
            continue;
          }
          return this.buildAntigravityFallbackResult(
            session,
            "网页响应在稳定完成前超时，且没有可用的后续池子；请从 handoffPacket 继续。",
            currentCallOutputs
          );
        }

        const droppedBelowThreshold = !this.ledger.canAcceptThinking(currentPool);

        if (parsed.needsContinue) {
          if (!droppedBelowThreshold && samePoolContinues < maxSamePoolContinues) {
            samePoolContinues++;
            session.handoffPacket = null;
            effectiveTask = `请紧接上一轮未完的分析继续完成剩余方案推导（原始任务：${cleanTask}），全部完成后在末尾标记 STATUS: DONE。`;
            logger.info("Continuing multi-part thinking on same pool with healthy quota", {
              pool: currentPool,
              samePoolContinues,
              remaining: updatedQuota.remaining,
            });
            continue;
          }

          if (droppedBelowThreshold && handoffs < this.config.maxHandoffs) {
            excludedPools.add(currentPool);
            const nextPool = this.pickEligiblePool(undefined, excludedPools);
            logger.info("Pool dropped below threshold mid-thinking; initiating handoff", {
              pool: currentPool,
              nextPool: nextPool ?? "antigravity",
              remaining: updatedQuota.remaining,
              threshold: this.ledger.getThreshold(currentPool),
            });
            await this.summarizeForHandoff(currentPool, session, nextPool ?? "antigravity");
            if (nextPool) {
              currentPool = nextPool;
              samePoolContinues = 0;
              effectiveTask = cleanTask;
              handoffs++;
              continue;
            }
            return this.buildAntigravityFallbackResult(
              session,
              `池子 ${currentPool} 额度跌破阈值 ${this.ledger.getThreshold(currentPool)}，且无其他可用外部池子。`,
              currentCallOutputs
            );
          }

          // A CONTINUE marker must never fall through to the completed result.
          const continuationPacket = parseHandoffPacketFromSummary(
            session.sessionId,
            session.originalTask,
            currentPool,
            parsed.cleanText.slice(-1200),
            session.accumulatedThinking
          );
          this.sessions.setHandoffPacket(session, continuationPacket);
          excludedPools.add(currentPool);
          const nextPool =
            handoffs < this.config.maxHandoffs
              ? this.pickEligiblePool(undefined, excludedPools)
              : undefined;
          if (nextPool) {
            currentPool = nextPool;
            samePoolContinues = 0;
            effectiveTask = cleanTask;
            handoffs++;
            continue;
          }
          return this.buildAntigravityFallbackResult(
            session,
            "模型仍标记 STATUS: CONTINUE，但续接次数或可用池子已耗尽；请从 handoffPacket 继续。",
            currentCallOutputs
          );
        }

        if (droppedBelowThreshold) {
          const proactivePacket = parseHandoffPacketFromSummary(
            session.sessionId,
            session.originalTask,
            currentPool,
            parsed.cleanText.slice(0, 600),
            session.accumulatedThinking
          );
          this.sessions.setHandoffPacket(session, proactivePacket);
        } else {
          session.handoffPacket = null;
        }

        session.status = "completed";
        this.sessions.save(session);

        return {
          status: "completed",
          sessionId: session.sessionId,
          activePool: currentPool,
          transportUsed: rawResult.transport,
          uiState: rawResult.uiState,
          latestThinking: currentCallOutputs.join("\n\n---\n") || parsed.cleanText,
          thinkingOutput: session.accumulatedThinking,
          handoffPacket: session.handoffPacket,
          handoffHistory: session.history,
          quota: this.ledger.getStatus(),
          instructionForAntigravity:
            "外部池子已完成深度思考、构建规划与完整代码清单，请直接依据 latestThinking（完整上下文见 thinkingOutput）在本地写入/修改文件、执行构建与测试命令并验证结果；若遇编译或测试报错，带上错误日志用相同 session_id 继续追问。",
        };
      } catch (err) {
        excludedPools.add(currentPool);
        const nextPool = this.pickEligiblePool(undefined, excludedPools);

        if (err instanceof PoolQuotaExhaustedError) {
          logger.warn("Pool reported runtime quota exhaustion", {
            pool: currentPool,
            message: err.message,
          });
          this.ledger.markExhausted(currentPool, err.message);

          const partial = err.partialText?.trim() || "";
          if (partial) {
            currentCallOutputs.push(partial);
            this.sessions.appendTurn(
              session,
              {
                timestamp: new Date().toISOString(),
                fromPool: session.lastPool ?? "none",
                toPool: currentPool,
                transport: provider.transport,
                reason: `runtime_quota_exhausted:${err.message.slice(0, 80)}`,
                remainingAfter: 0,
              },
              partial,
              currentPool,
              provider.transport,
              cleanTask
            );
          }

          const packet = parseHandoffPacketFromSummary(
            session.sessionId,
            session.originalTask,
            currentPool,
            partial.slice(0, 800) || `池子 ${currentPool} 触发实时限流 (${err.message})`,
            session.accumulatedThinking
          );
          this.sessions.setHandoffPacket(session, packet);

          if (nextPool && handoffs < this.config.maxHandoffs) {
            currentPool = nextPool;
            handoffs++;
            continue;
          }

          return this.buildAntigravityFallbackResult(
            session,
            `池子 ${currentPool} 触发实时限流，且无其他可用外部池子。`,
            currentCallOutputs
          );
        }

        if (err instanceof PoolAuthRequiredError) {
          logger.warn("Pool requires authentication", {
            pool: currentPool,
            url: err.url,
          });
          authFailureCount++;
          lastAuthFailureUrl = err.url;
          session.history.push({
            timestamp: new Date().toISOString(),
            fromPool: currentPool,
            toPool: nextPool ?? "antigravity",
            transport: provider.transport,
            reason: `auth_required:${err.url}`,
            remainingAfter: this.ledger.getRemaining(currentPool),
          });
          this.sessions.save(session);

          if (nextPool && handoffs < this.config.maxHandoffs) {
            currentPool = nextPool;
            handoffs++;
            continue;
          }

          session.status = "auth_required";
          this.sessions.save(session);
          return {
            status: "auth_required",
            sessionId: session.sessionId,
            activePool: "antigravity",
            transportUsed: "antigravity" as TransportId,
            latestThinking: currentCallOutputs.join("\n\n---\n"),
            thinkingOutput: session.accumulatedThinking,
            handoffPacket: session.handoffPacket,
            handoffHistory: session.history,
            quota: this.ledger.getStatus(),
            instructionForAntigravity: `外部池子需要手动登录或凭据校验 (${lastAuthFailureUrl})。请提示用户运行 pool_browser_login（网页池）或检查 API Key，或由 Antigravity 暂时接管当前任务。`,
          };
        }

        const errMsg = err instanceof Error ? err.message : String(err);
        logger.warn("Transient provider failure; failing over to next available pool", {
          pool: currentPool,
          error: errMsg,
        });
        this.ledger.markTransientFailure(currentPool, errMsg);
        session.history.push({
          timestamp: new Date().toISOString(),
          fromPool: currentPool,
          toPool: nextPool ?? "antigravity",
          transport: provider.transport,
          reason: `transient_error:${errMsg.slice(0, 100)}`,
          remainingAfter: this.ledger.getRemaining(currentPool),
        });
        if (session.accumulatedThinking && !session.handoffPacket) {
          const packet = parseHandoffPacketFromSummary(
            session.sessionId,
            session.originalTask,
            currentPool,
            session.accumulatedThinking.slice(-600),
            session.accumulatedThinking
          );
          this.sessions.setHandoffPacket(session, packet);
        } else {
          this.sessions.save(session);
        }

        if (nextPool && handoffs < this.config.maxHandoffs) {
          currentPool = nextPool;
          handoffs++;
          continue;
        }

        if (authFailureCount > 0 && lastAuthFailureUrl) {
          session.status = "auth_required";
          this.sessions.save(session);
          return {
            status: "auth_required",
            sessionId: session.sessionId,
            activePool: "antigravity",
            transportUsed: "antigravity",
            latestThinking: currentCallOutputs.join("\n\n---\n"),
            thinkingOutput: session.accumulatedThinking,
            handoffPacket: session.handoffPacket,
            handoffHistory: session.history,
            quota: this.ledger.getStatus(),
            instructionForAntigravity: `部分池子需要登录 (${lastAuthFailureUrl})，其余池子暂时不可用 (${errMsg})。请提示用户登录或由 Antigravity 直接接管执行。`,
          };
        }

        return this.buildAntigravityFallbackResult(
          session,
          `外部池子暂时不可达或页面结构异常 (${errMsg})，已自动降级由 Antigravity 本地接管。`,
          currentCallOutputs
        );
      }
    }

    return this.buildAntigravityFallbackResult(
      session,
      `已达到最大接力次数 (${this.config.maxHandoffs})，转回 Antigravity 收尾。`,
      currentCallOutputs
    );
  }
}
